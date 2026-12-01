import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterEach, describe, expect, it } from "vitest";
import {
  browserClusterNode,
  memoryObjectStore,
  type ObjectStore,
  workerdBucket,
} from "../src/index.js";
import {
  attachClusterBridge,
  loadNodeProject,
  nodeSqliteOpener,
  startWorkerdClusterPort,
  workerdPeers,
} from "../src/node.js";

// A node without sockets (a browser) in a workerd cluster, through the relay that pipes
// WebSockets to TCP (statewalker/cellb.dev#269): it calls objects a TCP node owns and serves its
// own to it, object to object in both directions. Here the relay node runs the browser's code on
// Node's WebSocket; e2e-browser/workerd-cluster.spec.ts runs it in Chromium with workerd.
const DIR = resolve(import.meta.dirname, "../conformance/projects/cluster-calls");
const KEY = "p78-cluster-key-".repeat(3);
const stops: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0).reverse()) await s();
});

async function relay(): Promise<string> {
  const server: Server = createServer((_q, r) => r.writeHead(404).end());
  const bridge = attachClusterBridge(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  stops.push(() => {
    bridge.close();
    return new Promise((r) => server.close(() => r()));
  });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/cluster`;
}

async function node(store: ObjectStore, via?: string, key = KEY) {
  const bucket = workerdBucket(store, { scriptName: "cluster-calls" });
  const cluster = via
    ? browserClusterNode(bucket, { key, scriptName: "cluster-calls", bridge: via })
    : undefined;
  const peers = cluster?.peers ?? workerdPeers(bucket, { key, scriptName: "cluster-calls" });
  const { runtime } = await loadNodeProject(DIR, {
    openSql: nodeSqliteOpener(mkdtempSync(join(tmpdir(), "p78-")), { pageCapture: true }),
    files: new MemFilesApi(),
    storage: bucket,
    peers,
  });
  const served = cluster
    ? await cluster.serve(runtime)
    : await startWorkerdClusterPort(runtime, bucket, { key, scriptName: "cluster-calls" });
  stops.push(async () => {
    await runtime.close();
    await served.close();
    peers.close();
    await bucket.close();
  });
  const get = async (path: string) =>
    (await runtime.fetch(new Request(`http://cellb${path}`))).text();
  return { get, address: served.address };
}
type Hops = { trail: { name: string; where: string; runtime: string }[]; payload: unknown };
const hops = (r: string) =>
  (JSON.parse(r) as Hops).trail.map((t) => `${t.name}@${t.where}`).join(" → ");

describe("P78 a socketless node in a workerd cluster, through the relay", () => {
  it("calls go object to object both ways between a TCP node and a relayed one", async () => {
    const store = memoryObjectStore();
    const t = await node(store);
    const r = await node(store, await relay());
    await t.get("/place?path=a&where=tcp");
    await r.get("/place?path=b&where=relay");
    // Every direction: entry → owner, and owner → owner, alternating.
    expect(hops(await t.get("/hop?path=b,a,b,a"))).toBe("b@relay → a@tcp → b@relay → a@tcp");
    expect(hops(await r.get("/hop?path=a,b,a,b"))).toBe("a@tcp → b@relay → a@tcp → b@relay");
    // Values of several kinds cross every hop and come back whole.
    const { payload } = JSON.parse(await r.get("/hop?path=a,b,a")) as Hops;
    expect(payload).toEqual({
      map: {
        map: [
          ["k", 1],
          [2, { set: ["x", null] }],
        ],
      },
      date: "1970-01-01T00:00:00.000Z",
      bytes: { bytes: [1, 2, 3, 250] },
      nested: { a: [1, "two", null, { deep: true }], big: { bigint: String(2n ** 70n) }, f: -0.5 },
    });
    // HTTP object to object, with bodies, both ways.
    expect(await t.get("/fetch?path=b,a,b")).toBe("201 b start > b@relay > a@tcp > b@relay");
    expect(await r.get("/fetch?path=a,b,a")).toBe("201 a start > a@tcp > b@relay > a@tcp");
    // An error thrown at the end comes back through every hop, as the type it was.
    expect(await t.get("/fail?path=b,a,b")).toBe("RangeError: refused by b");
    expect(await r.get("/fail?path=a,b,a")).toBe("RangeError: refused by a");
  }, 30_000);

  it("the relay carries no trust: a relayed node with the wrong key is refused both ways", async () => {
    const store = memoryObjectStore();
    const t = await node(store);
    const r = await node(store, await relay(), "another-cluster-key-xxxxxxxxxxxxxxxxxx");
    await t.get("/place?path=a&where=tcp");
    await r.get("/place?path=b&where=relay");
    expect(await r.get("/hop?path=a")).toMatch(/refused|unreachable/i);
    expect(await t.get("/hop?path=b")).toMatch(/refused|unreachable/i);
  }, 30_000);

  it("the relay dials only private addresses by default", async () => {
    const base = (await relay()).replace("http", "ws");
    const closed = await new Promise<number>((done) => {
      const ws = new WebSocket(`${base}/dial?target=${encodeURIComponent("8.8.8.8:443")}`);
      ws.onclose = (e) => done(e.code);
    });
    expect(closed).toBe(1008);
  });

  it("the relay refuses a browser page of another origin, and takes its own", async () => {
    // Browsers apply no CORS to WebSockets: without this, any site could reach the LAN through it.
    const { WebSocket: WsClient } = await import("ws");
    const base = (await relay()).replace("http", "ws");
    const host = new URL(base).host;
    const open = (origin: string, hostHeader?: string) =>
      new Promise<string>((done) => {
        const ws = new WsClient(`${base}/listen`, {
          origin,
          ...(hostHeader ? { headers: { host: hostHeader } } : {}),
        });
        ws.on("open", () => {
          ws.close();
          done("open");
        });
        ws.on("unexpected-response", (_q, res) => done(String(res.statusCode)));
        ws.on("error", () => done("error"));
      });
    expect(await open("https://evil.example")).toBe("403");
    expect(await open(`http://${host}`)).toBe("open");
    // DNS rebinding: the attacker's name, resolved to this machine, as Host and Origin alike.
    const rebound = `rebind.attacker.example:${new URL(base).port}`;
    expect(await open(`http://${rebound}`, rebound)).toBe("403");
  });
});
