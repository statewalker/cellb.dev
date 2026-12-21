import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import workerdBinary from "workerd";
import { cloudflareBackfill, memoryObjectStore } from "../src/index.js";
import { type FleetNode, startFleetNode } from "../src/node.js";
import { freePorts } from "../test/free-port.js";

// Lazy migration from Cloudflare (statewalker/cellb.dev#325). The real workerd (the pinned
// devDependency) stands in for Cloudflare: it runs the application wrapped with
// @rivet-dev/durable-object-migrator, as the Worker on Cloudflare would be. A cellb node serves
// the same application with `migrateFrom`: each named object copies itself on its first request,
// and a backfill, against a stand-in for Cloudflare's list API, copies the ones nobody asked for.

const WORKERD: string =
  typeof workerdBinary === "string"
    ? workerdBinary
    : (workerdBinary as unknown as { default: string }).default;
const FIXTURE = join(import.meta.dirname, "migrate-cloudflare");
const TOKEN = "test-token"; // the stand-in Worker's WORKER_MIGRATOR_TOKEN (its wrangler.json)

type Read = {
  count: number;
  last: { tag: string; when: Date | string } | null;
  hits: string[];
  alarm: number | null;
  name: string | null;
};

let cf: { p: ChildProcess; base: string; log: () => string };
let api: { server: Server; url: string; ids: string[] };

async function startWorkerd() {
  const [port] = await freePorts(1);
  const p = spawn(
    WORKERD,
    [
      "serve",
      "--experimental",
      join(FIXTURE, "wrangler.json"),
      "-s",
      `http=127.0.0.1:${port}`,
      "--data-dir",
      mkdtempSync(join(tmpdir(), "p11r-cf-")),
    ],
    {
      cwd: FIXTURE,
      env: {
        ...process.env,
        WORKERD_ESBUILD: createRequire(import.meta.url).resolve("esbuild/bin/esbuild"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let log = "";
  p.stdout?.on("data", (d) => (log += d));
  p.stderr?.on("data", (d) => (log += d));
  for (let i = 0; i < 150 && !log.includes("Listening"); i++) {
    if (p.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!log.includes("Listening")) {
    p.kill("SIGKILL");
    throw new Error(`workerd did not start:\n${log.slice(-2000)}`);
  }
  return { p, base: `http://127.0.0.1:${port}`, log: () => log };
}

/** Cloudflare's Durable Objects list API, for the backfill: one namespace, the given objects. */
async function startListApi() {
  const ids: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const json = (body: unknown) => res.writeHead(200).end(JSON.stringify(body));
    if (req.headers.authorization !== "Bearer cf-api-token") return res.writeHead(403).end("{}");
    if (url.pathname === "/accounts/acc/workers/durable_objects/namespaces")
      return json({
        success: true,
        result: [{ id: "ns-1", script: "migrate-cloudflare", class: "Counter" }],
        result_info: { total_pages: 1 },
      });
    if (url.pathname === "/accounts/acc/workers/durable_objects/namespaces/ns-1/objects")
      return json({
        success: true,
        result: ids.map((id) => ({ id, hasStoredData: true })),
        result_info: { cursor: "" },
      });
    res.writeHead(404).end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    server,
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    ids,
  };
}

const get = async (base: string, path: string) => {
  const r = await fetch(base + path);
  const text = await r.text();
  return { status: r.status, text, json: () => JSON.parse(text) };
};
const ok = async <T = Read>(base: string, path: string): Promise<T> => {
  const r = await get(base, path);
  if (r.status !== 200) throw new Error(`${path}: ${r.status} ${r.text}`);
  return r.json() as T;
};
/**
 * A request whose Worker lets the stub's error go uncaught: as on workerd serve, the client gets
 * a bare 500 "Internal Server Error" and the error's message is in the log (the node runs in this
 * process, so its log is this process's stderr).
 */
const uncaught = async (base: string, path: string) => {
  let log = "";
  const write = process.stderr.write.bind(process.stderr);
  const spy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown, ...rest) => {
    log += String(chunk);
    return write(chunk as string, ...(rest as []));
  }) as typeof process.stderr.write);
  try {
    return { ...(await get(base, path)), log };
  } finally {
    spy.mockRestore();
  }
};
const cfId = async (name: string) =>
  (
    (await (
      await fetch(`${cf.base}/__migrate/COUNTER/resolve?name=${name}`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
    ).json()) as { id: string }
  ).id;

const node = (store = memoryObjectStore()) =>
  startFleetNode({
    dir: join(FIXTURE, "cellb"),
    store,
    listen: "127.0.0.1:0",
    // a celld fleet node, as this was written for (durability is celld's log tier's)
    format: "celld",
    durability: "bucket",
    migrateFrom: { workerUrl: cf.base, token: TOKEN, retryDelayMs: 20 },
  });

describe("P11r migration from Cloudflare (@rivet-dev/durable-object-migrator)", () => {
  beforeAll(async () => {
    cf = await startWorkerd();
    api = await startListApi();
  }, 60_000);
  afterAll(async () => {
    cf?.p.kill("SIGKILL");
    await new Promise((r) => api?.server.close(r));
  });

  it("a named object moves on its first request: SQL rows, KV values, alarm; the source refuses it after", async () => {
    await ok(cf.base, "/hit/lazy/one");
    await ok(cf.base, "/hit/lazy/two");
    const armed = Date.now() + 3_600_000;
    await ok(cf.base, `/arm/lazy/${armed}`);
    const store = memoryObjectStore();
    let n: FleetNode = await node(store);
    try {
      const moved = await ok(n.url, "/read/lazy");
      expect(moved).toEqual({
        count: 2,
        last: { tag: "two", when: "1970-01-01T00:00:00.000Z" }, // a Date in KV, as JSON here
        hits: ["1:one", "2:two"],
        alarm: armed,
        name: "lazy",
      });
      // The imported alarm is in the fleet's wake index, so another node fires it if this one
      // goes away before it is due (Cloudflare deleted its own when the object moved).
      const wakes = await store.list("wake/entries/");
      expect(wakes).toHaveLength(1);
      // The Cloudflare copy refuses app traffic now: a late write cannot land there.
      const refused = await get(cf.base, "/hit/lazy/late");
      expect(refused.status).toBe(503);
      expect(refused.text).toMatch(/migrator\.moved/);
      // Writes continue on cellb, AUTOINCREMENT included: nothing lost, nothing doubled.
      expect(await ok(n.url, "/hit/lazy/three")).toMatchObject({
        count: 3,
        hits: ["1:one", "2:two", "3:three"],
      });
      // A restarted node does not import again (the export of a moved object still answers,
      // with the data of the move: importing it again would undo the third write).
      await n.close();
      n = await node(store);
      expect(await ok(n.url, "/read/lazy")).toMatchObject({ count: 3 });
    } finally {
      await n.close();
    }
  });

  it("an alarm due soon fires on cellb after the move, not on Cloudflare", async () => {
    await ok(cf.base, "/hit/alarmed/one");
    await ok(cf.base, `/arm/alarmed/${Date.now() + 2_500}`);
    const n = await node();
    try {
      expect((await ok(n.url, "/read/alarmed")).alarm).not.toBeNull();
      await new Promise((r) => setTimeout(r, 4_500));
      expect(await ok<boolean>(n.url, "/fired/alarmed")).toBe(true);
      expect((await get(cf.base, "/fired/alarmed")).status).toBe(503); // moved, never fired there
    } finally {
      await n.close();
    }
  }, 20_000);

  it("backfill copies the objects nobody asked for, once, and a second run changes nothing", async () => {
    for (const name of ["idle-1", "idle-2"]) {
      await ok(cf.base, `/hit/${name}/one`);
      await ok(cf.base, `/hit/${name}/two`);
    }
    await ok(cf.base, "/hit/busy/one");
    api.ids.splice(
      0,
      api.ids.length,
      ...(await Promise.all(["idle-1", "idle-2", "busy"].map(cfId))),
    );
    const n = await node();
    try {
      // `busy` moves on a request first; the backfill finds it already copied.
      expect(await ok(n.url, "/hit/busy/two")).toMatchObject({ count: 2 });
      const positions: string[] = [];
      const backfill = (startAt: string | null) =>
        cloudflareBackfill({
          workerUrl: cf.base,
          token: TOKEN,
          nodeUrl: n.url,
          binding: "COUNTER",
          cloudflare: {
            apiToken: "cf-api-token",
            accountId: "acc",
            scriptName: "migrate-cloudflare",
            className: "Counter",
            apiUrl: api.url,
          },
          startAt,
          updateStartAt: (at) => void positions.push(at),
        });
      expect(await backfill(null)).toEqual({ done: 3, failed: [] });
      expect(positions.length).toBeGreaterThan(0);
      for (const name of ["idle-1", "idle-2"]) {
        expect((await get(cf.base, `/read/${name}`)).status).toBe(503);
        expect(await ok(n.url, `/read/${name}`)).toMatchObject({
          count: 2,
          hits: ["1:one", "2:two"],
        });
      }
      // Again from the start: every object is skipped by its marker; no write is doubled or lost.
      expect(await backfill(null)).toEqual({ done: 3, failed: [] });
      expect(await ok(n.url, "/read/busy")).toMatchObject({ count: 2, hits: ["1:one", "2:two"] });
      expect(await ok(n.url, "/read/idle-1")).toMatchObject({ count: 2 });
    } finally {
      await n.close();
    }
  }, 30_000);

  it("the wake route needs the migrator's token", async () => {
    const n = await node();
    try {
      const r = await fetch(`${n.url}/__migrate/COUNTER/wake?name=x`, { method: "POST" });
      expect(r.status).toBe(401);
      const wrong = await fetch(`${n.url}/__migrate/COUNTER/wake?name=x`, {
        method: "POST",
        headers: { authorization: "Bearer nope" },
      });
      expect(wrong.status).toBe(401);
    } finally {
      await n.close();
    }
  });

  it("an object first opened by id alone is not marked imported: its next open by name fails loudly", async () => {
    await ok(cf.base, "/hit/by-id/cloudflare");
    const store = memoryObjectStore();
    let n = await node(store);
    try {
      // The app passed the id around (idFromString of a name's id): no name to look up.
      const ns = n.runtime.env.COUNTER as {
        idFromName(name: string): { toString(): string };
        idFromString(id: string): unknown;
        get(id: unknown): { read(): Promise<Read> };
      };
      const byId = ns.get(ns.idFromString(ns.idFromName("by-id").toString()));
      expect(await byId.read()).toMatchObject({ count: 0, name: null });
      // Opened again (here: a restarted node) by name, the import would replace what the object
      // made meanwhile: refused, not skipped. (While the id-only instance stays open, a request
      // by name reaches it: #359.)
      await n.close();
      n = await node(store);
      const r = await uncaught(n.url, "/read/by-id");
      expect(r.status).toBe(500);
      expect(r.text).toBe("Internal Server Error");
      expect(r.log).toMatch(/has data on cellb that did not come from the migration/);
      // The Cloudflare copy is not orphaned: it still serves.
      expect(await ok(cf.base, "/read/by-id")).toMatchObject({ count: 1 });
    } finally {
      await n.close();
    }
  });

  it("an object with data on cellb before the migration is not overwritten", async () => {
    await ok(cf.base, "/hit/both/cloudflare");
    // Served on cellb first without the migration: its own data.
    const store = memoryObjectStore();
    const plain = await startFleetNode({
      dir: join(FIXTURE, "cellb"),
      store,
      listen: "127.0.0.1:0",
      format: "celld",
      durability: "bucket",
    });
    await ok(plain.url, "/hit/both/cellb");
    await plain.close();
    const n = await node(store);
    try {
      const r = await uncaught(n.url, "/read/both");
      expect(r.status).toBe(500);
      expect(r.text).toBe("Internal Server Error");
      expect(r.log).toMatch(/has data on cellb that did not come from the migration/);
      // The Cloudflare copy still serves: nothing was exported.
      expect(await ok(cf.base, "/read/both")).toMatchObject({ count: 1 });
    } finally {
      await n.close();
    }
  });
});
