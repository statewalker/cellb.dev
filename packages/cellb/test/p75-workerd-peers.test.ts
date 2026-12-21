import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterEach, describe, expect, it } from "vitest";
import {
  createWebSocketClass,
  memoryObjectStore,
  type ObjectStore,
  workerdBucket,
} from "../src/index.js";
import {
  loadNodeProject,
  nodeSqliteOpener,
  parseServeArgs,
  startWorkerdClusterPort,
  workerdPeers,
} from "../src/node.js";
import { captureUncaught } from "./helpers.js";

// CellB nodes in one cluster that speak workerd's peer protocol (statewalker/cellb.dev#270):
// each serves its objects on a cluster port (CONNECT with the cluster key's MAC, then Cap'n Proto
// RPC) and reaches the others' objects through theirs. P11o runs the same against workerd.
const WORKER = `
import { DurableObject } from "cloudflare:workers";
export class Counter extends DurableObject {
  increment(by = 1) {
    const n = (this.ctx.storage.kv.get("n") ?? 0) + by;
    this.ctx.storage.kv.put("n", n);
    return n;
  }
  echo(value) { return { value, name: this.ctx.id.name ?? null }; }
  fail() { throw new TypeError("no such thing"); }
  async fetch(request) {
    if (request.headers.get("upgrade") === "websocket") {
      const pair = new WebSocketPair();
      const server = pair[1];
      server.accept();
      server.addEventListener("message", (e) => server.send("echo " + e.data + " #" + this.increment()));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return new Response("n=" + this.increment() + " " + request.method + " " + (await request.text()), {
      status: 201,
      headers: { "x-object": "counter", "set-cookie": "a=1" },
    });
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const [, op, name] = url.pathname.split("/");
    const stub = env.COUNTER.getByName(name);
    if (op === "inc") return new Response(String(await stub.increment(Number(url.searchParams.get("by") ?? 1))));
    if (op === "echo") return Response.json(await stub.echo({ a: [1, "two", null], d: new Date(0) }));
    if (op === "fail") return stub.fail().then(() => new Response("?"), (e) => new Response(e.name + ": " + e.message));
    if (op === "ws") return stub.fetch(request);
    if (op === "fetch") return stub.fetch(new Request("http://do/" + name, { method: "POST", body: "x".repeat(Number(url.searchParams.get("size") ?? 5)) }));
    return new Response("not found", { status: 404 });
  },
};
`;

const dir = mkdtempSync(join(tmpdir(), "p75-"));
writeFileSync(join(dir, "index.js"), WORKER);
writeFileSync(
  join(dir, "wrangler.json"),
  JSON.stringify({
    name: "p75",
    main: "index.js",
    compatibility_date: "2026-10-01",
    durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["Counter"] }],
  }),
);
const KEY = "p75-cluster-key-".repeat(3);
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0).reverse()) await s();
});

async function node(store: ObjectStore, key = KEY) {
  const bucket = workerdBucket(store, { scriptName: "p75" });
  const peers = workerdPeers(bucket, { key, scriptName: "p75" });
  const { runtime } = await loadNodeProject(dir, {
    openSql: nodeSqliteOpener(mkdtempSync(join(tmpdir(), "p75-db-")), { pageCapture: true }),
    files: new MemFilesApi(),
    storage: bucket,
    peers,
  });
  const port = await startWorkerdClusterPort(runtime, bucket, { key, scriptName: "p75" });
  const stop = async () => {
    await runtime.close();
    await port.close();
    peers.close();
    await bucket.close();
  };
  stops.push(stop);
  const get = async (path: string) => {
    const r = await runtime.fetch(new Request(`http://cellb${path}`));
    return { status: r.status, text: await r.text(), headers: r.headers };
  };
  return { runtime, bucket, port, get, stop };
}

describe("P75 CellB nodes through workerd's cluster port", () => {
  it("a stub call reaches the owner on another node, values and errors included", async () => {
    const store = memoryObjectStore();
    const a = await node(store);
    const b = await node(store);
    expect((await a.get("/inc/bob")).text).toBe("1");
    expect((await b.get("/inc/bob?by=5")).text).toBe("6");
    expect((await a.get("/inc/bob")).text).toBe("7");
    expect(JSON.parse((await b.get("/echo/bob")).text)).toEqual({
      value: { a: [1, "two", null], d: "1970-01-01T00:00:00.000Z" },
      name: "bob",
    });
    expect((await b.get("/fail/bob")).text).toBe("TypeError: no such thing");
  }, 30_000);

  it("a fetch reaches the owner with its body, status and headers", async () => {
    const store = memoryObjectStore();
    const a = await node(store);
    const b = await node(store);
    expect((await a.get("/inc/carol")).text).toBe("1");
    const r = await b.get("/fetch/carol?size=100000");
    expect(r.status).toBe(201);
    expect(r.headers.get("x-object")).toBe("counter");
    expect(r.text).toBe(`n=2 POST ${"x".repeat(100000)}`);
  }, 30_000);

  it("refuses a peer without the cluster key", async () => {
    const store = memoryObjectStore();
    const a = await node(store);
    const b = await node(store, "another-cluster-key-xxxxxxxxxxxxxxxxxx");
    expect((await a.get("/inc/dave")).text).toBe("1");
    const log = captureUncaught();
    const r = await b.get("/inc/dave");
    log.stop();
    expect([r.status, r.text]).toEqual([500, "Internal Server Error"]);
    expect(log.lines.join("\n")).toMatch(/refused|unreachable/i);
  }, 30_000);

  it("a WebSocket to an object on another node crosses as one, both ways", async () => {
    const store = memoryObjectStore();
    const a = await node(store);
    const b = await node(store);
    expect((await a.get("/inc/erin")).text).toBe("1");
    const WS = createWebSocketClass((url, p) => b.runtime.connectWebSocket(url, p));
    const ws = new WS("ws://cellb/ws/erin");
    const got: string[] = [];
    await new Promise<void>((ok, fail) => {
      ws.onopen = () => ok();
      ws.onerror = () => fail(new Error("websocket error"));
    });
    const next = () =>
      new Promise<string>((r) => (ws.onmessage = (e: MessageEvent) => r(String(e.data))));
    for (const m of ["one", "two"]) {
      const reply = next();
      ws.send(m);
      got.push(await reply);
    }
    expect(got).toEqual(["echo one #2", "echo two #3"]);
    ws.close(1000, "done");
    expect((await a.get("/inc/erin")).text).toBe("4");
  }, 30_000);

  it("cellb serve takes --format workerd with workerd's environment", () => {
    const env = {
      WORKERD_CLUSTER_BUCKET: "s3://b/app",
      WORKERD_CLUSTER_KEY: "k".repeat(64),
      AWS_ENDPOINT_URL: "http://127.0.0.1:9000",
    };
    expect(parseServeArgs(["proj", "--format", "workerd"], env)).toMatchObject({
      dir: "proj",
      format: "workerd",
      clusterKey: "k".repeat(64),
      bucket: { name: "b", prefix: "app" },
      endpoint: "http://127.0.0.1:9000",
    });
    expect(() => parseServeArgs(["--format", "workerd", "--bucket", "s3://b"], {})).toThrow(
      /cluster-key/,
    );
    expect(() => parseServeArgs(["--format", "x", "--bucket", "s3://b"], {})).toThrow(/--format/);
    // celld's stays the default, with celld's variables.
    expect(parseServeArgs([], { CELLD_BUCKET: "s3://c" }).format).toBeUndefined();
  });

  it("the cluster port refuses malformed, stale, replayed or misdirected CONNECTs", async () => {
    const { connectAuth } = await import("../src/workerd-peer/node-cluster.js");
    const { createHmac } = await import("node:crypto");
    const { connect } = await import("node:net");
    const a = await node(memoryObjectStore());
    const [host, port] = [a.port.address.split(":")[0], Number(a.port.address.split(":")[1])];
    const send = (auth: string) =>
      new Promise<string>((ok) => {
        const s = connect(port, host, () =>
          s.write(
            `CONNECT cluster:1 HTTP/1.1\r\nhost: cluster:1\r\ncf-cluster-auth: ${auth}\r\n\r\n`,
          ),
        );
        s.once("data", (d) => {
          ok(d.toString().split("\r\n")[0]);
          s.destroy();
        });
      });
    const mac = (n: string, target: string, ms: string, nonce: string) =>
      createHmac("sha256", KEY)
        .update(`workerd cluster connect v2\n${n}\n${target}\n${ms}\n${nonce}`)
        .digest("hex");
    const me = a.bucket.node;
    const good = connectAuth(KEY, me, a.port.address);
    expect(await send(good)).toBe("HTTP/1.1 200 OK");
    expect(await send(good)).toMatch(/403/); // the same nonce again
    const nonce = "ab".repeat(16);
    expect(await send(`${me}.NaN.${nonce}.${mac(me, a.port.address, "NaN", nonce)}`)).toMatch(
      /403/,
    );
    const old = String(Date.now() - 120_000);
    expect(await send(`${me}.${old}.${nonce}.${mac(me, a.port.address, old, nonce)}`)).toMatch(
      /403/,
    );
    const ms = String(Date.now());
    expect(await send(`${me}.${ms}.${nonce}.${mac(me, a.port.address, ms, nonce)}.x`)).toMatch(
      /403/,
    );
    expect(await send(`${me}.${ms}.${nonce}.${mac(me, "10.0.0.9:7000", ms, nonce)}`)).toMatch(
      /403/,
    );
    const other = "0".repeat(32);
    expect(await send(`${other}.${ms}.${nonce}.${mac(other, a.port.address, ms, nonce)}`)).toMatch(
      /403/,
    );
  }, 30_000);
});
