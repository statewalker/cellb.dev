import { describe, expect, it } from "vitest";
import {
  type CellSeed,
  type CellStorage,
  createCellRuntime,
  DurableObject,
  type DurableObjectState,
  type SeedFn,
} from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";

// A cell's seed (statewalker/cellb.dev#325): it fills the cell before the object's first
// construction, its writes commit through the storage like an event's, and a failed seed
// fails the waiting events and runs again on the next one.

class Box extends DurableObject {
  static constructedWith: unknown[] = [];
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    // What the constructor sees: the seeded table is already there.
    Box.constructedWith.push(
      ctx.storage.sql.exec("SELECT count(*) AS n FROM sqlite_master WHERE name = 'items'").one().n,
    );
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS items (k TEXT PRIMARY KEY, v TEXT)");
  }
  async read() {
    return {
      items: this.ctx.storage.sql.exec("SELECT k, v FROM items ORDER BY k").toArray(),
      kv: Object.fromEntries(await this.ctx.storage.list()),
      alarm: await this.ctx.storage.getAlarm(),
      tables: this.ctx.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .toArray()
        .map((r) => r.name),
    };
  }
  async put(k: string, v: unknown) {
    await this.ctx.storage.put(k, v);
  }
  sql(q: string) {
    return this.ctx.storage.sql.exec(q).toArray();
  }
  async deleteAll() {
    await this.ctx.storage.deleteAll();
  }
  async alarm() {}
}

const runtime = (seed: SeedFn, opts: { dir?: string; storage?: CellStorage } = {}) =>
  createCellRuntime({
    worker: { Box, default: {} },
    durableObjects: { BOX: { className: "Box" } },
    openSql: nodeSqliteOpener(opts.dir),
    storage: opts.storage,
    seedCell: ({ id }) => (id.name?.startsWith("seeded") ? seed : undefined),
  });

const fill: SeedFn = async (cell: CellSeed) => {
  if (cell.state === "done") return;
  expect(cell.hasData()).toBe(false);
  cell.setState("started");
  await cell.commit();
  cell.exec("CREATE TABLE items (k TEXT PRIMARY KEY, v TEXT)");
  cell.exec("INSERT INTO items VALUES ('a', 'one'), ('b', 'two')");
  cell.kvPut("count", 2);
  cell.kvPut("when", new Date(0));
  cell.setAlarm(Date.now() + 3_600_000);
  cell.setState("done");
};

describe("P90 cell seed: an import before the first construction", () => {
  it("the constructor and the first event see the seeded SQL, KV and alarm", async () => {
    Box.constructedWith = [];
    const rt = runtime(fill);
    const box = (rt.env.BOX as any).getByName("seeded-1");
    const got = await box.read();
    expect(got.items).toEqual([
      { k: "a", v: "one" },
      { k: "b", v: "two" },
    ]);
    expect(got.kv).toEqual({ count: 2, when: new Date(0) });
    expect(got.alarm).toBeGreaterThan(Date.now());
    // the import marker is internal, as celld's own `_cf_` tables are: the object cannot read it
    await expect(box.sql("SELECT * FROM _cf_IMPORT")).rejects.toThrow(/not authorized|_cf_/);
    expect(Box.constructedWith).toEqual([1]);
    await rt.close();
  });

  it("runs once: a reopened cell (and one after deleteAll) is not seeded again", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "p90-"));
    let runs = 0;
    const counting: SeedFn = async (cell) => {
      runs++;
      await fill(cell);
    };
    const rt1 = runtime(counting, { dir });
    await (rt1.env.BOX as any).getByName("seeded-2").put("extra", 1);
    await (rt1.env.BOX as any).getByName("seeded-2").deleteAll();
    await rt1.close();
    const rt2 = runtime(
      async (cell) => {
        runs++;
        expect(cell.state).toBe("done");
      },
      { dir },
    );
    const got = await (rt2.env.BOX as any).getByName("seeded-2").read();
    expect(got.items).toEqual([]); // deleteAll dropped the seeded table; the constructor made it anew
    expect(got.kv).toEqual({});
    expect(runs).toBe(2);
    await rt2.close();
  });

  it("a failing seed fails the waiting events, keeps nothing, and runs again on the next event", async () => {
    let attempt = 0;
    const flaky: SeedFn = async (cell) => {
      attempt++;
      if (cell.state === "started") cell.reset();
      cell.setState("started");
      await cell.commit();
      cell.exec("CREATE TABLE items (k TEXT PRIMARY KEY, v TEXT)");
      cell.exec("INSERT INTO items VALUES ('a', 'partial')");
      cell.kvPut("partial", true);
      if (attempt === 1) throw new Error("the source went away");
      cell.exec("UPDATE items SET v = 'whole'");
      cell.setState("done");
    };
    Box.constructedWith = [];
    const rt = runtime(flaky);
    const ns = rt.env.BOX as any;
    await expect(ns.getByName("seeded-3").read()).rejects.toThrow(/the source went away/);
    expect(Box.constructedWith).toEqual([]); // the object never started on partial data
    const got = await ns.getByName("seeded-3").read();
    expect(got.items).toEqual([{ k: "a", v: "whole" }]);
    expect(got.kv).toEqual({ partial: true });
    expect(attempt).toBe(2);
    await rt.close();
  });

  it("the seed's writes reach the storage's durability like an event's commit", async () => {
    const commits: number[] = [];
    const storage: CellStorage = {
      durability: {
        committed: (_cellKey, c) => {
          commits.push(c.seq);
          return Promise.resolve();
        },
      },
    };
    const rt = runtime(fill, { storage });
    await (rt.env.BOX as any).getByName("seeded-4").read();
    expect(commits.length).toBeGreaterThan(0);
    await rt.close();
  });

  it("openObject opens a renamed class's object under its storage name, after its seed", async () => {
    let seeded = 0;
    const rt = createCellRuntime({
      worker: { Box, default: {} },
      // a class renamed from "OldBox" keeps its storage name (statewalker/cellb.dev#182)
      durableObjects: { BOX: { className: "Box", storageName: "OldBox" } },
      openSql: nodeSqliteOpener(),
      seedCell: () => async (cell) => {
        seeded++;
        await fill(cell);
      },
    });
    const ns = rt.env.BOX as any;
    await rt.openObject("BOX", ns.idFromName("renamed"));
    expect(seeded).toBe(1);
    expect((await ns.getByName("renamed").read()).items).toHaveLength(2);
    await expect(rt.openObject("NOPE", ns.idFromName("x"))).rejects.toThrow(
      /no Durable Object binding/,
    );
    await rt.close();
  });

  it("cells without a seed open as before", async () => {
    const rt = runtime(fill);
    const got = await (rt.env.BOX as any).getByName("plain").read();
    expect(got.items).toEqual([]);
    expect(got.tables).not.toContain("_cf_IMPORT");
    await rt.close();
  });
});
