import { spawn } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createWebSocketClass, s3ObjectStore } from "../src/index.js";
import { freePorts } from "../test/free-port.js";
import {
  BUCKET,
  cellb,
  clusterKey,
  ENDPOINT,
  enabled,
  KEYS,
  project as projectOf,
  workerd,
} from "./workerd-interop.js";

// The real workerd (the pinned `workerd` devDependency, `workerd serve --experimental` in
// cluster mode) and CellB on ONE S3 bucket served by a local RustFS, in workerd's format
// (statewalker/cellb.dev#269): an object moves between them through workerd's ownership
// records, its log and snapshots, after a clean stop of its owner and after its owner's lease
// expired. Runs with the run's bucket: the global setup (test/test-bucket.ts) provides RustFS
// (RUSTFS_ENDPOINT) and the bucket (TEST_BUCKET) for the interop run (`pnpm interop`), or with
// WORKERD_INTEROP=1 alone (no celld needed).
const WORKER = `
import { DurableObject } from "cloudflare:workers";
export class Counter extends DurableObject {
  increment() {
    const n = (this.ctx.storage.kv.get("n") ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS visits (n INTEGER, by TEXT)");
    this.ctx.storage.sql.exec("INSERT INTO visits VALUES (?, ?)", n, globalThis.navigator?.userAgent ?? "?");
    return n;
  }
  visits() {
    return this.ctx.storage.sql.exec("SELECT count(*) AS c FROM visits").one().c;
  }
  async fetch(request) {
    if (request.headers.get("upgrade") === "websocket") {
      const pair = new WebSocketPair();
      const server = pair[1];
      server.accept();
      server.addEventListener("message", (e) => server.send("echo " + e.data + " #" + this.increment()));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    const n = this.increment();
    return new Response("n=" + n + " body=" + (await request.text()) + " via=" + request.headers.get("x-via"), {
      headers: { "x-served-by": globalThis.navigator?.userAgent ?? "?" },
    });
  }
  async arm(inMs) {
    await this.ctx.storage.setAlarm(Date.now() + inMs);
    return "armed";
  }
  async alarm() {
    const fired = this.ctx.storage.kv.get("fired") ?? [];
    fired.push(this.ctx.id.name ?? null);
    this.ctx.storage.kv.put("fired", fired);
  }
  alarms() {
    return this.ctx.storage.kv.get("fired") ?? [];
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const [, op, name] = url.pathname.split("/");
    const stub = env.COUNTER.getByName(name);
    if (op === "inc") return new Response(String(await stub.increment()));
    if (op === "visits") return new Response(String(await stub.visits()));
    if (op === "ws") return stub.fetch(request);
    if (op === "fetch") return stub.fetch(new Request("http://do/" + name, { method: "POST", body: "hello " + name, headers: { "x-via": "worker" } }));
    if (op === "arm") return new Response(String(await stub.arm(Number(url.searchParams.get("in")))));
    if (op === "alarms") return new Response(JSON.stringify(await stub.alarms()));
    return new Response("not found", { status: 404 });
  },
};
`;

// A facet whose name workerd URI-encodes in its lane name ("child%20box/db").
const FACETS = `
import { DurableObject } from "cloudflare:workers";
export class Child extends DurableObject {
  async bump() {
    const n = ((await this.ctx.storage.get("n")) ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    return n;
  }
}
export class Counter extends DurableObject {
  async fetch() {
    const child = this.ctx.facets.get("child box", () => ({ class: this.ctx.exports.Child }));
    const own = ((await this.ctx.storage.get("visits")) ?? 0) + 1;
    await this.ctx.storage.put("visits", own);
    return Response.json({ facet: await child.bump(), parent: own });
  }
}
export default {
  fetch(request, env) {
    return env.COUNTER.getByName("p").fetch(request);
  },
};
`;

const project = (code = WORKER) => projectOf(code);

describe.skipIf(!enabled)("P11o workerd and cellb on one RustFS bucket, workerd's format", () => {
  it("an object moves workerd → cellb → workerd on clean stops", async () => {
    const dir = project();
    const prefix = `p11o-${Math.random().toString(36).slice(2, 8)}`;
    const key = clusterKey();

    const w1 = await workerd(dir, prefix, key);
    expect(await w1.get("/inc/alice")).toBe("1");
    expect(await w1.get("/inc/alice")).toBe("2");
    expect(await w1.get("/inc/alice")).toBe("3");
    await w1.stop();
    if (process.env.P11O_DEBUG) {
      const st = s3ObjectStore({
        endpoint: ENDPOINT,
        bucket: BUCKET,
        prefix,
        region: "us-east-1",
        ...KEYS,
      });
      for (const k of await st.list("v1/"))
        console.log(
          k,
          k.endsWith(".json") ? new TextDecoder().decode((await st.get(k))?.body) : "",
        );
    }

    const c = await cellb(dir, prefix);
    expect(await c.get("/inc/alice")).toBe("4");
    expect(await c.get("/visits/alice")).toBe("4");
    expect(await c.get("/inc/bob")).toBe("1"); // born on cellb
    expect(await c.get("/inc/bob")).toBe("2");
    await c.stop();

    const w2 = await workerd(dir, prefix, key);
    expect(await w2.get("/inc/alice")).toBe("5");
    expect(await w2.get("/visits/alice")).toBe("5");
    expect(await w2.get("/inc/bob")).toBe("3");
    await w2.stop();

    const c2 = await cellb(dir, prefix);
    expect(await c2.get("/inc/alice")).toBe("6");
    expect(await c2.get("/inc/bob")).toBe("4");
    await c2.stop();
  }, 120_000);

  it("workerd takes an object over from a cellb node that died holding it", async () => {
    const dir = project();
    const prefix = `p11o-${Math.random().toString(36).slice(2, 8)}`;
    const key = clusterKey();
    const c = await cellb(dir, prefix, 3_000);
    expect(await c.get("/inc/carol")).toBe("1");
    expect(await c.get("/inc/carol")).toBe("2");
    await c.crash();

    const w = await workerd(dir, prefix, key);
    expect(await w.get("/inc/carol")).toBe("3");
    await w.stop();
  }, 120_000);

  it("cellb takes an object over from a workerd node that died holding it", async () => {
    const dir = project();
    const prefix = `p11o-${Math.random().toString(36).slice(2, 8)}`;
    const w = await workerd(dir, prefix, clusterKey());
    expect(await w.get("/inc/dave")).toBe("1");
    expect(await w.get("/inc/dave")).toBe("2");
    await w.kill();

    const c = await cellb(dir, prefix);
    // Refused while workerd's lease is live, taken once it has run out.
    let answer = "";
    for (let i = 0; i < 60 && !answer; i++) {
      answer = await c.get("/inc/dave").catch(() => "");
      if (!answer) await new Promise((r) => setTimeout(r, 1_000));
    }
    expect(answer).toBe("3");
    expect(await c.get("/visits/dave")).toBe("3");
    await c.stop();
  }, 120_000);

  it("an alarm armed on cellb fires on workerd after cellb stops, and the other way round", async () => {
    // Nothing touches the object between arming and the check: the alarm must have fired
    // through the index (a survivor adopting the stopped node's entry), not because the check
    // opened the object.
    const dir = project();
    const prefix = `p11o-${Math.random().toString(36).slice(2, 8)}`;
    const key = clusterKey();

    // cellb arms, stops (its entry stays under its expired record); workerd adopts and fires it.
    const c = await cellb(dir, prefix);
    expect(await c.get("/arm/eve?in=2000")).toBe("armed");
    await c.stop();
    const w = await workerd(dir, prefix, key);
    await new Promise((r) => setTimeout(r, 14_000)); // workerd's alarm rounds: every 5 s
    expect(await w.get("/alarms/eve")).toBe('["eve"]');

    // workerd arms, stops cleanly; cellb adopts its entry and fires it, named.
    expect(await w.get("/arm/frank?in=2000")).toBe("armed");
    await w.stop();
    const c2 = await cellb(dir, prefix, 20_000, 500);
    await new Promise((r) => setTimeout(r, 6_000));
    expect(await c2.get("/alarms/frank")).toBe('["frank"]');
    await c2.stop();
  }, 180_000);

  it("facets move with their object, in lanes named as workerd names them", async () => {
    const dir = project(FACETS);
    const prefix = `p11o-${Math.random().toString(36).slice(2, 8)}`;
    const key = clusterKey();
    const w = await workerd(dir, prefix, key);
    expect(JSON.parse(await w.get("/"))).toEqual({ facet: 1, parent: 1 });
    expect(JSON.parse(await w.get("/"))).toEqual({ facet: 2, parent: 2 });
    await w.stop();

    const c = await cellb(dir, prefix);
    expect(JSON.parse(await c.get("/"))).toEqual({ facet: 3, parent: 3 });
    await c.stop();

    const w2 = await workerd(dir, prefix, key);
    expect(JSON.parse(await w2.get("/"))).toEqual({ facet: 4, parent: 4 });
    await w2.stop();

    const c2 = await cellb(dir, prefix);
    expect(JSON.parse(await c2.get("/"))).toEqual({ facet: 5, parent: 5 });
    await c2.stop();
  }, 120_000);

  it("live nodes of both runtimes reach each other's objects: stub calls and fetch", async () => {
    const dir = project();
    const prefix = `p11o-${Math.random().toString(36).slice(2, 8)}`;
    const key = clusterKey();
    const w = await workerd(dir, prefix, key);
    const c = await cellb(dir, prefix, 20_000, 30_000, key);

    // workerd owns alice; cellb's worker calls it (JS RPC, then fetch) over the cluster port.
    expect(await w.get("/inc/alice")).toBe("1");
    expect(await c.get("/inc/alice")).toBe("2");
    expect(await c.get("/fetch/alice")).toBe("n=3 body=hello alice via=worker");
    expect(await w.get("/visits/alice")).toBe("3");

    // cellb owns bob; workerd's worker calls it on cellb's cluster port.
    expect(await c.get("/inc/bob")).toBe("1");
    // workerd learns of a node from its listing of node records, once a lease round: until then
    // it fails a request for an object the new node owns.
    let n = "";
    for (let i = 0; i < 30 && !n; i++) {
      n = await w.get("/inc/bob").catch(() => "");
      if (!n) await new Promise((r) => setTimeout(r, 1_000));
    }
    expect(n).toBe("2");
    expect(await w.get("/fetch/bob")).toBe("n=3 body=hello bob via=worker");
    expect(await c.get("/visits/bob")).toBe("3");

    await c.stop();
    await w.stop();
  }, 120_000);

  it("WebSockets cross between live nodes of both runtimes", async () => {
    const dir = project();
    const prefix = `p11o-${Math.random().toString(36).slice(2, 8)}`;
    const key = clusterKey();
    const w = await workerd(dir, prefix, key);
    const c = await cellb(dir, prefix, 20_000, 30_000, key);
    const talk = async (ws: WebSocket, messages: string[]) => {
      await new Promise<void>((ok, fail) => {
        ws.onopen = () => ok();
        ws.onerror = () => fail(new Error("websocket error"));
      });
      const got: string[] = [];
      for (const m of messages) {
        const reply = new Promise<string>(
          (r) => (ws.onmessage = (e: MessageEvent) => r(String(e.data))),
        );
        ws.send(m);
        got.push(await reply);
      }
      ws.close(1000, "done");
      return got;
    };

    // workerd owns gina; a socket opened on cellb reaches it.
    expect(await w.get("/inc/gina")).toBe("1");
    const CellbWS = createWebSocketClass((url, p) => c.runtime.connectWebSocket(url, p));
    expect(await talk(new CellbWS("ws://cellb/ws/gina") as WebSocket, ["a", "b"])).toEqual([
      "echo a #2",
      "echo b #3",
    ]);

    // cellb owns hank; a socket opened on workerd reaches it (once workerd lists cellb's node).
    expect(await c.get("/inc/hank")).toBe("1");
    let n = "";
    for (let i = 0; i < 30 && !n; i++) {
      n = await w.get("/inc/hank").catch(() => "");
      if (!n) await new Promise((r) => setTimeout(r, 1_000));
    }
    expect(n).toBe("2");
    const ws = new WebSocket(`${w.base.replace("http", "ws")}/ws/hank`);
    expect(await talk(ws, ["c", "d"])).toEqual(["echo c #3", "echo d #4"]);

    await c.stop();
    await w.stop();
  }, 120_000);

  it("cellb serve --format workerd joins a workerd cluster", async () => {
    const dir = project();
    const prefix = `p11o-${Math.random().toString(36).slice(2, 8)}`;
    const key = clusterKey();
    const w = await workerd(dir, prefix, key);
    const [listen, internal] = await freePorts(2);
    const cli = spawn(
      process.execPath,
      [
        join(import.meta.dirname, "../test/cellb-cli.mjs"),
        "serve",
        dir,
        "--format",
        "workerd",
        "--bucket",
        `s3://${BUCKET}/${prefix}`,
        "--endpoint",
        ENDPOINT,
        "--listen",
        `127.0.0.1:${listen}`,
        "--internal-listen",
        `127.0.0.1:${internal}`,
      ],
      {
        env: {
          ...process.env,
          WORKERD_CLUSTER_KEY: key,
          AWS_ACCESS_KEY_ID: KEYS.accessKeyId,
          AWS_SECRET_ACCESS_KEY: KEYS.secretAccessKey,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let log = "";
    cli.stdout?.on("data", (d: Buffer) => (log += d));
    cli.stderr?.on("data", (d: Buffer) => (log += d));
    const base = `http://127.0.0.1:${listen}`;
    const get = async (path: string) => {
      const r = await fetch(base + path);
      const text = await r.text();
      if (!r.ok) throw new Error(`cellb serve ${path}: ${r.status} ${text}\n${log.slice(-1500)}`);
      return text;
    };
    try {
      for (let i = 0; i < 100; i++) {
        if (
          await fetch(`${base}/visits/nobody`).then(
            () => true,
            () => false,
          )
        )
          break;
        await new Promise((r) => setTimeout(r, 200));
      }
      const t0 = Date.now();
      const at = (m: string) => process.env.P11O_TRACE && console.log(`${Date.now() - t0} ms ${m}`);
      at("ready");
      expect(await w.get("/inc/alice")).toBe("1");
      at("alice on workerd");
      expect(await get("/inc/alice")).toBe("2"); // workerd's object, through cellb serve
      at("alice through cellb serve");
      expect(await get("/inc/bob")).toBe("1"); // cellb serve's own
      at("bob on cellb serve");
      let n = "";
      for (let i = 0; i < 30 && !n; i++) {
        n = await w.get("/inc/bob").catch(() => "");
        if (!n) await new Promise((r) => setTimeout(r, 1_000));
      }
      expect(n).toBe("2");
    } finally {
      if (process.env.P11O_TRACE) console.log(log.slice(-2000));
      cli.kill("SIGTERM");
      await new Promise((r) => cli.once("exit", r));
      await w.stop();
    }
  }, 120_000);
});
