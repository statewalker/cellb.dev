import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import type { MessageTarget } from "@statewalker/webrun-rpc";
import { afterEach, describe, expect, it } from "vitest";
import {
  browserClusterNode,
  type ClusterTransport,
  clusterCache,
  memoryObjectStore,
  type ObjectStore,
  relayTransport,
  webSocketRelay,
  workerdBucket,
} from "../src/index.js";
import {
  attachClusterBridge,
  loadNodeProject,
  nodeSqliteOpener,
  serveClusterRelay,
  startWorkerdClusterPort,
  workerdPeers,
} from "../src/node.js";

// A node without sockets (a browser, a worker) in a workerd cluster, through the relay
// (statewalker/cellb.dev#269): webrun-rpc ports over a webrun-wire message pipe, each piped to
// TCP. It calls objects a TCP node owns and serves its own to it, object to object in both
// directions, over a WebSocket (webrun-streams-ws) or a MessagePort. Here the relayed node runs
// the browser's code on Node; e2e-browser/workerd-cluster.spec.ts runs it in Chromium.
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

/** A relay over a MessagePort: the relay end in this realm, as a worker or a page would hold it. */
function portRelay(): () => Promise<ClusterTransport> {
  return async () => {
    const { port1, port2 } = new MessageChannel();
    // Both ends ask for structured clones: a MessagePort needs no msgpack.
    const relay = await serveClusterRelay(port1 as unknown as MessageTarget, {
      codec: "structured",
    });
    stops.push(() => relay.close());
    return relayTransport(port2 as unknown as MessageTarget, { codec: "structured" });
  };
}

async function node(
  store: ObjectStore,
  via?: string | (() => Promise<ClusterTransport>),
  key = KEY,
  /** The nodes' leases, and so the cluster cache's times (a tenth of workerd's: 2 s). */
  leaseTtlMs?: number,
) {
  const bucket = workerdBucket(store, { scriptName: "cluster-calls", leaseTtlMs });
  const cluster = via
    ? browserClusterNode(bucket, {
        key,
        scriptName: "cluster-calls",
        ...(typeof via === "string" ? { bridge: via } : { relay: via }),
      })
    : undefined;
  const peers = cluster?.peers ?? workerdPeers(bucket, { key, scriptName: "cluster-calls" });
  const cache = leaseTtlMs
    ? clusterCache(bucket, peers, { scriptName: "cluster-calls", leaseTtlMs })
    : undefined;
  const { runtime } = await loadNodeProject(DIR, {
    openSql: nodeSqliteOpener(mkdtempSync(join(tmpdir(), "p78-")), { pageCapture: true }),
    files: new MemFilesApi(),
    storage: bucket,
    peers,
    ...(cache && { sharedServices: { cache: cache.service } }),
  });
  const services = cache?.services;
  const served = cluster
    ? await cluster.serve(runtime, { services })
    : await startWorkerdClusterPort(runtime, bucket, {
        key,
        scriptName: "cluster-calls",
        services,
      });
  stops.push(async () => {
    await cache?.leave();
    cache?.close();
    await runtime.close();
    await served.close();
    peers.close();
    await cluster?.close();
    await bucket.close();
  });
  const get = async (path: string) =>
    (await runtime.fetch(new Request(`http://cellb${path}`))).text();
  return { get, address: served.address };
}
type Hops = { trail: { name: string; where: string; runtime: string }[]; payload: unknown };
const hops = (r: string) =>
  (JSON.parse(r) as Hops).trail.map((t) => `${t.name}@${t.where}`).join(" → ");

type Node = Awaited<ReturnType<typeof node>>;
async function bothWays(t: Node, r: Node) {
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
}

describe("P78 a socketless node in a workerd cluster, through the relay", () => {
  it("calls go object to object both ways between a TCP node and a relayed one (WebSocket)", async () => {
    const store = memoryObjectStore();
    await bothWays(await node(store), await node(store, await relay()));
  }, 30_000);

  it("a TCP node and a relayed one share one Cache API cache, both ways", async () => {
    // statewalker/cellb.dev#564: each key held by one node of the two, its messages to the
    // other's cache service through the relay; a node serves its keys 2.5 s after it registered.
    const store = memoryObjectStore();
    const t = await node(store, undefined, KEY, 2_000);
    const r = await node(store, await relay(), KEY, 2_000);
    await new Promise((done) => setTimeout(done, 3_000));
    // Until both serve their keys and each has the other in its view (a node that missed a
    // renewal under load joins again).
    const probes = Array.from({ length: 16 }, (_, i) => `probe${i}`);
    for (let round = 0, end = Date.now() + 15_000; ; round++) {
      for (const k of probes) await t.get(`/cache?k=${k}&v=${round}`);
      const got = await Promise.all(
        probes.flatMap((k) => [t, r].map((n) => n.get(`/cache?k=${k}`))),
      );
      if (got.every((g) => g === `hit ${round}`)) break;
      if (Date.now() > end) throw new Error(`the nodes do not share one cache: ${got}`);
      await new Promise((done) => setTimeout(done, 200));
    }
    const keys = Array.from({ length: 8 }, (_, i) => `k${i}`);
    for (const [i, k] of keys.entries()) await (i % 2 ? t : r).get(`/cache?k=${k}&v=${k}`);
    for (const k of keys) {
      expect(await t.get(`/cache?k=${k}`)).toBe(`hit ${k}`);
      expect(await r.get(`/cache?k=${k}`)).toBe(`hit ${k}`);
    }
    for (const [i, k] of keys.entries()) await (i % 2 ? r : t).get(`/cache?k=${k}&v=${k}-2`);
    for (const k of keys) {
      expect(await r.get(`/cache?k=${k}`)).toBe(`hit ${k}-2`);
      expect(await t.get(`/cache?k=${k}`)).toBe(`hit ${k}-2`);
    }
    for (const [i, k] of keys.entries())
      expect(await (i % 2 ? t : r).get(`/cache?k=${k}&delete`)).toBe("true");
    for (const k of keys) {
      expect(await t.get(`/cache?k=${k}`)).toBe("miss");
      expect(await r.get(`/cache?k=${k}`)).toBe("miss");
    }
  }, 30_000);

  it("ends that agree on their codec relay; msgpack by default works on any pipe", async () => {
    // A MessagePort wrapped on one side only (a worker adapter, say) and raw on the other: with
    // the default codec both ends still read each other.
    const { port1, port2 } = new MessageChannel();
    const wrapped = {
      postMessage: (m: unknown) => port1.postMessage(m),
      addEventListener: (t: string, l: (e: MessageEvent) => void) =>
        port1.addEventListener(t as "message", l),
      removeEventListener: (t: string, l: (e: MessageEvent) => void) =>
        port1.removeEventListener(t as "message", l),
      start: () => port1.start(),
    };
    const relay = await serveClusterRelay(wrapped as unknown as MessageTarget);
    const t = await relayTransport(port2 as unknown as MessageTarget);
    const listened = await Promise.race([t.listen(() => {}).then(() => "listened"), sleep(3_000)]);
    expect(listened).toBe("listened");
    await t.close();
    await relay.close();
  });

  it("the same over a MessagePort to the relay", async () => {
    const store = memoryObjectStore();
    await bothWays(await node(store), await node(store, portRelay()));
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
    const t = await portRelay()();
    const ended = await t.dial("8.8.8.8:443").then(
      (s) =>
        new Promise<string>((done) => {
          s.onData(() => done("data"));
          s.onClose(() => done("closed"));
        }),
      () => "refused",
    );
    expect(["refused", "closed"]).toContain(ended);
    await t.close();
  });

  it("the relay refuses a browser page of another origin, and takes its own", async () => {
    // Browsers apply no CORS to WebSockets: without this, any site could reach the LAN through it.
    const { WebSocket: WsClient } = await import("ws");
    const base = (await relay()).replace("http", "ws");
    const host = new URL(base).host;
    const open = (origin: string, hostHeader?: string) =>
      new Promise<string>((done) => {
        const ws = new WsClient(base, {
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

  it("a bridge counts its listen ports across all its nodes' pipes", async () => {
    const server: Server = createServer((_q, r) => r.writeHead(404).end());
    const bridge = attachClusterBridge(server, { maxListeners: 1 });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    stops.push(() => {
      bridge.close();
      return new Promise((r) => server.close(() => r()));
    });
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/cluster`;
    const a = await webSocketRelay(url);
    const b = await webSocketRelay(url);
    stops.push(() => a.close());
    stops.push(() => b.close());
    const la = await a.listen(() => {});
    await expect(b.listen(() => {})).rejects.toThrow(); // the bridge's one port is taken
    la.close();
    // A refused listen does not block the transport: once the port is free, it listens.
    let lb: { close(): void } | undefined;
    for (let i = 0; i < 50 && !lb; i++)
      lb = await b.listen(() => {}).catch(() => new Promise<undefined>((r) => setTimeout(r, 20)));
    expect(lb?.close).toBeTypeOf("function");
    lb?.close();
  });

  it("a dead MessagePort is noticed by both ends (keepalive)", async () => {
    const { port1, port2 } = new MessageChannel();
    const relay = await serveClusterRelay(port1 as unknown as MessageTarget, { keepaliveMs: 50 });
    const t = await relayTransport(port2 as unknown as MessageTarget, { keepaliveMs: 50 });
    await sleep(200); // a few pings answered: each knows the other was alive
    // The relay's side goes silent (its worker terminated): both ends notice.
    port1.close();
    await expect(Promise.race([t.closed.then(() => "closed"), sleep(3_000)])).resolves.toBe(
      "closed",
    );
    await expect(Promise.race([relay.closed.then(() => "closed"), sleep(3_000)])).resolves.toBe(
      "closed",
    );
  });

  it("closing a relayed node closes its relay pipe", async () => {
    const store = memoryObjectStore();
    const opened: ClusterTransport[] = [];
    const open = portRelay();
    const bucket = workerdBucket(store, { scriptName: "cluster-calls" });
    const n = browserClusterNode(bucket, {
      key: KEY,
      scriptName: "cluster-calls",
      relay: async () => {
        const t = await open();
        opened.push(t);
        return t;
      },
    });
    const { runtime } = await loadNodeProject(DIR, {
      openSql: nodeSqliteOpener(mkdtempSync(join(tmpdir(), "p78-")), { pageCapture: true }),
      files: new MemFilesApi(),
      storage: bucket,
      peers: n.peers,
    });
    await n.serve(runtime);
    await runtime.close();
    await n.close();
    await bucket.close();
    expect(opened).toHaveLength(1);
    await expect(Promise.race([opened[0].closed.then(() => "closed"), sleep(1_000)])).resolves.toBe(
      "closed",
    );
  });
});

const sleep = (ms: number) => new Promise<string>((r) => setTimeout(() => r("timeout"), ms));
