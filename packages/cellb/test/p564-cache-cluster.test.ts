import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { memoryObjectStore, type ObjectStore } from "../src/index.js";
import { type FleetNode, startFleetNode } from "../src/node.js";

// The Cache API across a workerd cluster's nodes, as workerd 1.20261217.1 runs it in a cluster
// (server/services/cache-cluster.rs over cluster/logic/cache.rs): one cache, each key held by the
// node rendezvous hashing ranks first among the live nodes, near copies leased to the others for
// a lease and invalidated by every write before it is done; a node serves nothing until it has
// been in the cluster `joinMs`, and keeps nothing across a restart. statewalker/cellb.dev#564.
//
// The nodes' leases are 2 s, a tenth of workerd's: the cache's times are a tenth too, as
// workerd's `unsafeTimeDivisor` divides both (a join of 2.5 s, near copies leased for 100 ms).

const KEY = "k".repeat(64);
const LEASE = 2_000;
const JOIN = 2_500;
const temps: string[] = [];
const nodes: FleetNode[] = [];
afterAll(async () => {
  await Promise.all(nodes.map((n) => n.close().catch(() => {})));
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

/** `/put?k=&v=` stores v under k for an hour, `/get?k=` matches k, `/del?k=` deletes it. */
function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "p564-"));
  temps.push(dir);
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({ name: "p564", main: "index.js", compatibility_date: "2026-01-01" }),
  );
  writeFileSync(
    join(dir, "index.js"),
    `export default {
      async fetch(request) {
        const url = new URL(request.url);
        const key = new Request("https://cache.example/" + url.searchParams.get("k"));
        if (url.pathname === "/put") {
          await caches.default.put(key, new Response(url.searchParams.get("v"), {
            headers: { "cache-control": "max-age=3600", "x-node": "put" },
          }));
          return new Response("put");
        }
        if (url.pathname === "/del") return new Response(String(await caches.default.delete(key)));
        const hit = await caches.default.match(key);
        return new Response(hit ? "hit " + (await hit.text()) : "miss");
      },
    };`,
  );
  return dir;
}

const start = async (dir: string, store: ObjectStore, data?: string, leaseTtlMs = LEASE) => {
  const n = await startFleetNode({
    dir,
    store,
    listen: "127.0.0.1:0",
    format: "workerd",
    clusterKey: KEY,
    leaseTtlMs,
    ...(data && { data }),
  });
  nodes.push(n);
  return n;
};

const text = async (url: string) => {
  const res = await fetch(url);
  const body = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${body}`);
  return body;
};

/** Until `f` gives `want` (the cluster's views settle within a listing or two). */
async function until<T>(f: () => Promise<T>, want: T, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  let last = await f();
  while (last !== want && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 100));
    last = await f();
  }
  return last;
}

/**
 * Until every node of `nodes` serves its keys and has the others in its view: probes put through
 * the first are found through all (with 16 keys, each node holds some). A node that missed a
 * renewal under load joins again, as workerd's does, which with leases of 2 s comes soon.
 */
async function serving(nodes: FleetNode[], ms = 15_000) {
  const probes = Array.from({ length: 16 }, (_, i) => `probe${i}`);
  const end = Date.now() + ms;
  for (let round = 0; ; round++) {
    for (const k of probes) await text(`${nodes[0].url}/put?k=${k}&v=${round}`);
    let all = true;
    for (const n of nodes)
      for (const k of probes)
        if ((await text(`${n.url}/get?k=${k}`)) !== `hit ${round}`) all = false;
    if (all) return;
    if (Date.now() > end) throw new Error("the nodes do not share one cache");
    await new Promise((r) => setTimeout(r, 200));
  }
}

describe("P564: one cache across a workerd cluster's CellB nodes", () => {
  it("a node serves no cache before it has been in the cluster joinMs", async () => {
    // Leases of 4 s here (a join of 5 s), so that the node is still joining when it is asked
    // however long it took to start.
    const t0 = Date.now();
    const a = await start(project(), memoryObjectStore(), undefined, 4_000);
    // Joining: a put is not stored, as on a workerd node not yet active.
    await text(`${a.url}/put?k=early&v=1`);
    expect(await text(`${a.url}/get?k=early`)).toBe("miss");
    expect(Date.now() - t0).toBeLessThan(5_000);
    await new Promise((r) => setTimeout(r, t0 + 5_000 + 500 - Date.now()));
    const late = async () => {
      await text(`${a.url}/put?k=late&v=1`);
      return text(`${a.url}/get?k=late`);
    };
    expect(await until(late, "hit 1", 5_000)).toBe("hit 1");
  }, 30_000);

  it("what one node stores, writes and deletes, every node sees", async () => {
    const dir = project();
    const store = memoryObjectStore();
    const a = await start(dir, store);
    const b = await start(dir, store);
    await new Promise((r) => setTimeout(r, JOIN + 500));
    await serving([a, b]);
    // Both active, both in each other's view: what one stores the other finds.
    const keys = Array.from({ length: 8 }, (_, i) => `k${i}`);
    for (const k of keys) await text(`${a.url}/put?k=${k}&v=${k}-a`);
    for (const k of keys)
      expect(await until(() => text(`${b.url}/get?k=${k}`), `hit ${k}-a`)).toBe(`hit ${k}-a`);
    for (const k of keys) expect(await text(`${a.url}/get?k=${k}`)).toBe(`hit ${k}-a`);
    // A write through either node replaces the value everywhere, near copies included.
    for (const k of keys) await text(`${b.url}/put?k=${k}&v=${k}-b`);
    for (const k of keys) {
      expect(await text(`${a.url}/get?k=${k}`)).toBe(`hit ${k}-b`);
      expect(await text(`${b.url}/get?k=${k}`)).toBe(`hit ${k}-b`);
    }
    // A delete through one node is a miss on both, and says the value was there.
    for (const k of keys) expect(await text(`${a.url}/del?k=${k}`)).toBe("true");
    for (const k of keys) {
      expect(await text(`${b.url}/get?k=${k}`)).toBe("miss");
      expect(await text(`${a.url}/get?k=${k}`)).toBe("miss");
    }
    expect(await text(`${b.url}/del?k=k0`)).toBe("false");
  }, 60_000);

  it("a node that leaves takes its keys with it; one that restarts keeps nothing", async () => {
    const dir = project();
    const store = memoryObjectStore();
    const data = mkdtempSync(join(tmpdir(), "p564-data-"));
    temps.push(data);
    const a = await start(dir, store, data);
    const b = await start(dir, store);
    await new Promise((r) => setTimeout(r, JOIN + 500));
    await serving([a, b]);
    const keys = Array.from({ length: 16 }, (_, i) => `r${i}`);
    for (const k of keys) await text(`${a.url}/put?k=${k}&v=${k}`);
    for (const k of keys)
      expect(await until(() => text(`${b.url}/get?k=${k}`), `hit ${k}`)).toBe(`hit ${k}`);
    // b leaves: the keys it held are gone, the others stay on a.
    await b.close();
    const left = await Promise.all(
      keys.map((k) => until(() => text(`${a.url}/get?k=${k}`), "miss", 4_000)),
    );
    expect(left.filter((h) => h === "miss").length).toBeGreaterThan(0);
    expect(left.every((h, i) => h === "miss" || h === `hit ${keys[i]}`)).toBe(true);
    const kept = keys.filter((_, i) => left[i] !== "miss");
    expect(kept.length).toBeGreaterThan(0);
    // A new node in b's place has nothing of what b held.
    const c = await start(dir, store);
    await new Promise((r) => setTimeout(r, JOIN + 500));
    await serving([a, c]);
    for (const k of keys) {
      const hit = await text(`${c.url}/get?k=${k}`);
      expect(hit === "miss" || (kept.includes(k) && hit === `hit ${k}`)).toBe(true);
    }
    // a restarts on its data directory: its cache is not there any more.
    await a.close();
    const d = await start(dir, store, data);
    await new Promise((r) => setTimeout(r, JOIN + 500));
    await serving([c, d]);
    for (const k of keys) {
      expect(await text(`${d.url}/get?k=${k}`)).toBe("miss");
      expect(await text(`${c.url}/get?k=${k}`)).toBe("miss");
    }
  }, 90_000);
});
