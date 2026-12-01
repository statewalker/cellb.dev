import { describe, expect, it } from "vitest";
import { DATA_WORKER } from "./workerd-data-worker.js";
import { cellb, clusterKey, enabled, project, workerd } from "./workerd-interop.js";

// Rich data between the real workerd and CellB on one RustFS bucket, in workerd's format
// (statewalker/cellb.dev#269). P11o moves counters; here every handover carries a database
// with every column type, indexes, a WITHOUT ROWID table, FTS5, views, triggers, blobs across
// the page size and into overflow chains, schema changes, freed pages, KV values of every
// structured-clone type, committed and rolled-back transactions, alarms, facets, a database of
// several MB, freed and reused pages, deleteAll, workerd's compaction (64 batches) and crashes. The object
// dumps all of it canonically (workerd-data-worker.ts): the dump after a handover must equal
// the one before it, on the other runtime.

type Node = { get(path: string): Promise<string> };
const call = async <T = Digest>(node: Node, method: string, name: string, ...args: unknown[]) => {
  const q = args.length ? `?args=${encodeURIComponent(JSON.stringify(args))}` : "";
  const body = JSON.parse(await node.get(`/${method}/${encodeURIComponent(name)}${q}`));
  return body.ok as T;
};
type Digest = {
  schema: unknown[];
  tables: Record<string, unknown[]>;
  kv: [string, unknown][];
  alarm: number | null;
  size: number;
};
/**
 * The same data on both sides. The database's size may differ by CellB's own tables: it creates
 * workerd's _cf_KV and _cf_METADATA as it opens an object, where workerd creates them on first
 * use (statewalker/cellb.dev#279).
 */
function same(got: Digest, want: Digest) {
  const { size: a, ...gotData } = got;
  const { size: b, ...wantData } = want;
  expect(gotData).toEqual(wantData);
  expect(Math.abs(a - b)).toBeLessThanOrEqual(2 * 4096);
}
const prefixOf = () => `p11p-${Math.random().toString(36).slice(2, 8)}`;
const dir = () => project(DATA_WORKER, ["Store"]);

/** Retries `f` until it answers (a takeover waits out the dead owner's lease). */
async function eventually<T>(f: () => Promise<T>, seconds = 60): Promise<T> {
  let last: unknown;
  for (let i = 0; i < seconds; i++) {
    try {
      return await f();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
  throw last;
}

describe.skipIf(!enabled)("P11p rich data between workerd and cellb, workerd's format", () => {
  it("four rounds of changes alternate workerd ⇄ cellb: each side sees exactly the other's data", async () => {
    const d = dir();
    const prefix = prefixOf();
    const key = clusterKey();
    const start = [
      () => workerd(d, prefix, key),
      () => cellb(d, prefix),
      () => workerd(d, prefix, key),
      () => cellb(d, prefix),
      () => workerd(d, prefix, key),
    ];
    let before: Digest | undefined;
    let listings: unknown;
    let leaves: Record<string, { rows: [number, string][] }> | undefined;
    for (let round = 1; round <= 4; round++) {
      const node = await start[round - 1]();
      try {
        if (before) {
          same(await call(node, "digest", "obj"), before);
          expect(await call(node, "listings", "obj", round - 1)).toEqual(listings);
        }
        // workerd's rounds commit in chunks; CellB's are one transaction each (see the worker).
        const now = await call(node, "round", "obj", round, round % 2 === 1);
        expect(now.tables.items.length).toBeGreaterThan(100 * round);
        // The rolled-back transaction left nothing; the committed one is there.
        expect(now.kv.map(([k]) => k)).toContain(`tx/${round}`);
        expect(now.kv.map(([k]) => k)).not.toContain(`tx/rolled/${round}`);
        listings = await call(node, "asyncApi", "obj", round);
        const f = await call<Record<string, { rows: [number, string][] }>>(
          node,
          "facets",
          "obj",
          round,
        );
        if (leaves)
          for (const [name, leaf] of Object.entries(f))
            expect(leaf.rows.filter(([n]) => n < round * 100)).toEqual(leaves[name].rows);
        leaves = f;
        before = await call(node, "digest", "obj");
      } finally {
        await node.stop();
      }
    }
    const last = await start[4]();
    try {
      same(await call(last, "digest", "obj"), before as Digest);
    } finally {
      await last.stop();
    }
  }, 300_000);

  it("past workerd's compaction, then a crash: every acknowledged write survives, both ways", async () => {
    const d = dir();
    const prefix = prefixOf();
    const key = clusterKey();
    // workerd: 100 batches (compacted after 64), then SIGKILL holding the object.
    const w = await workerd(d, prefix, key);
    expect(await call(w, "ticks", "obj", 0, 100)).toBe(100);
    await call(w, "round", "obj", 1, true);
    const atKill = await call(w, "digest", "obj");
    await w.kill();
    // cellb takes it once workerd's lease has run out, then commits as many and crashes.
    const c = await cellb(d, prefix, 3_000);
    same(await eventually(() => call(c, "digest", "obj")), atKill);
    expect(await call(c, "ticks", "obj", 100, 100)).toBe(200);
    await call(c, "round", "obj", 2);
    const atCrash = await call(c, "digest", "obj");
    await c.crash();
    const w2 = await workerd(d, prefix, key);
    try {
      same(await eventually(() => call(w2, "digest", "obj")), atCrash);
      expect(await call(w2, "ticks", "obj", 200, 10)).toBe(210);
    } finally {
      await w2.stop();
    }
  }, 300_000);

  it("a database of several MB grows on one side, frees most of it on the other, and reuses it", async () => {
    const d = dir();
    const prefix = prefixOf();
    const key = clusterKey();
    const w = await workerd(d, prefix, key);
    expect(await call<number>(w, "grow", "obj", 8)).toBeGreaterThan(8_000_000);
    const grown = await call(w, "digest", "obj");
    await w.stop();

    const c = await cellb(d, prefix);
    same(await call(c, "digest", "obj"), grown);
    const { before, after } = await call<{ before: number; after: number }>(c, "shrink", "obj");
    expect(after).toBeLessThan(before / 2);
    const shrunk = await call(c, "digest", "obj");
    expect(shrunk.size).toBe(after);
    await c.stop();

    const w2 = await workerd(d, prefix, key);
    same(await call(w2, "digest", "obj"), shrunk);
    // Rows into the freed pages: the file need not grow.
    await call(w2, "grow", "obj", 3);
    const regrown = await call(w2, "digest", "obj");
    await w2.stop();

    const c2 = await cellb(d, prefix);
    try {
      same(await call(c2, "digest", "obj"), regrown);
    } finally {
      await c2.stop();
    }
  }, 300_000);

  it("many objects written at once move together", async () => {
    const d = dir();
    const prefix = prefixOf();
    const key = clusterKey();
    const names = Array.from({ length: 10 }, (_, i) => `obj ${i}/ü`);
    const w = await workerd(d, prefix, key);
    const one = await Promise.all(names.map((n) => call(w, "round", n, 1, true)));
    await w.stop();
    const c = await cellb(d, prefix);
    for (const [i, d] of (await Promise.all(names.map((n) => call(c, "digest", n)))).entries())
      same(d, one[i]);
    const two = await Promise.all(names.map((n) => call(c, "round", n, 2)));
    await c.stop();
    const w2 = await workerd(d, prefix, key);
    try {
      for (const [i, d] of (await Promise.all(names.map((n) => call(w2, "digest", n)))).entries())
        same(d, two[i]);
    } finally {
      await w2.stop();
    }
  }, 300_000);

  it("an alarm and deleteAll cross with the data", async () => {
    const d = dir();
    const prefix = prefixOf();
    const key = clusterKey();
    const at = Date.now() + 3_600_000;
    const c = await cellb(d, prefix);
    await call(c, "round", "obj", 1);
    await call(c, "armAt", "obj", at);
    const armed = await call(c, "digest", "obj");
    expect(armed.alarm).toBe(at);
    await c.stop();

    const w = await workerd(d, prefix, key);
    same(await call(w, "digest", "obj"), armed);
    const wiped = await call(w, "wipe", "obj");
    expect(Object.keys(wiped.tables)).toEqual(["fresh"]);
    expect(wiped.kv.map(([k]) => k)).toEqual(["after-wipe"]);
    await w.stop();

    const c2 = await cellb(d, prefix);
    try {
      same(await call(c2, "digest", "obj"), wiped);
    } finally {
      await c2.stop();
    }
  }, 300_000);

  it("live nodes of both runtimes write the same objects through each other", async () => {
    const d = dir();
    const prefix = prefixOf();
    const key = clusterKey();
    const w = await workerd(d, prefix, key);
    const c = await cellb(d, prefix, 20_000, 30_000, key);
    try {
      // One object owned by each runtime; every round enters through the other one, so the
      // data and the dumps cross the peer protocol both ways.
      await call(w, "round", "on-w", 1, true);
      await call(c, "round", "on-c", 1);
      for (let round = 2; round <= 3; round++) {
        // Peers learn of each other at their next listing: retried until routed.
        const viaC = await eventually(() => call(c, "round", "on-w", round, true));
        const viaW = await eventually(() => call(w, "round", "on-c", round));
        expect(await call(w, "digest", "on-w")).toEqual(viaC);
        expect(await call(c, "digest", "on-c")).toEqual(viaW);
        same(await call(c, "digest", "on-w"), viaC);
        same(await call(w, "digest", "on-c"), viaW);
      }
    } finally {
      await c.stop();
      await w.stop();
    }
  }, 300_000);
});
