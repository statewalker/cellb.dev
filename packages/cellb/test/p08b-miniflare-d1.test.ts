import { describe, expect, it } from "vitest";
import { D1DatabaseObject } from "../src/bindings/d1.js";
import { createCellRuntime } from "../src/index.js";
import { simulatorFetcher } from "../src/miniflare-compat/simulator-fetcher.js";
import { nodeSqliteOpener } from "../src/node.js";
// @ts-expect-error — generated JS bundles (scripts/vendor-miniflare.mjs), no .d.ts
import makeD1Binding from "../vendor/miniflare/d1-api.js";

// A complete D1 binding: workerd's own TypeScript client (src/cloudflare/internal/d1-api.ts,
// unchanged) talks to workerd's D1 object (src/workerd/server/d1/d1.js, ported as
// src/bindings/d1.ts; Miniflare's simulator until statewalker/cellb.dev#274), on cellb's
// synchronous SQLite.
function setup() {
  const rt = createCellRuntime({
    worker: { D1DatabaseObject, default: {} },
    durableObjects: { D1_OBJECTS: { className: "D1DatabaseObject" } },
    openSql: nodeSqliteOpener(),
  });
  return makeD1Binding({ fetcher: simulatorFetcher(rt.env.D1_OBJECTS as never, "db-main") });
}

describe("P08b D1 = workerd's d1-api.ts client + workerd's D1 object", () => {
  it("exec, prepare/bind/run, all, first, raw", async () => {
    const db = setup();
    await db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, age INTEGER)");
    const ins = await db
      .prepare("INSERT INTO users (name, age) VALUES (?, ?)")
      .bind("ada", 36)
      .run();
    expect(ins.success).toBe(true);
    expect(ins.meta.changes).toBe(1);
    await db.prepare("INSERT INTO users (name, age) VALUES (?1, ?2)").bind("alan", 41).run();
    const all = await db.prepare("SELECT name, age FROM users ORDER BY id").all();
    expect(all.results).toEqual([
      { name: "ada", age: 36 },
      { name: "alan", age: 41 },
    ]);
    expect(await db.prepare("SELECT name FROM users WHERE age > ?").bind(40).first("name")).toBe(
      "alan",
    );
    expect(await db.prepare("SELECT name, age FROM users ORDER BY id").raw()).toEqual([
      ["ada", 36],
      ["alan", 41],
    ]);
  });

  it("exports a table as SQL (Miniflare's PRAGMA miniflare_d1_export, wrangler d1 export)", async () => {
    // Its dump reads each table's columns with PRAGMA table_info=<table>, which ctx.storage.sql's
    // pragma rules allow as workerd's do (statewalker/cellb.dev#281).
    const db = setup();
    await db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)");
    await db.prepare("INSERT INTO users (name) VALUES (?)").bind("ada").run();
    const dump = (await db
      .prepare("PRAGMA miniflare_d1_export(?,?,?);")
      .bind(0, 0, "users")
      .raw()) as string[][];
    const sql = dump.flat().join("\n");
    expect(sql).toContain("CREATE TABLE users");
    expect(sql).toMatch(/INSERT INTO "users" .*'ada'/);
  });

  it("batch runs atomically: a failing statement rolls back the whole batch", async () => {
    const db = setup();
    await db.exec("CREATE TABLE t (x INTEGER UNIQUE)");
    const stmt = db.prepare("INSERT INTO t VALUES (?)");
    const ok = await db.batch([stmt.bind(1), stmt.bind(2)]);
    expect(ok.map((r: { success: boolean }) => r.success)).toEqual([true, true]);
    await expect(db.batch([stmt.bind(3), stmt.bind(1)])).rejects.toThrow(/UNIQUE/);
    expect((await db.prepare("SELECT x FROM t ORDER BY x").raw()).flat()).toEqual([1, 2]);
  });

  it("a failing query in flight does not roll back a concurrent query's write", async () => {
    // EmDash 1.5's D1 driver: buffered SELECTs on missing tables fail while Kysely's migrator
    // creates its lock table; each query is a storage.transaction() of the simulator.
    const db = setup();
    const failing = db
      .prepare("SELECT * FROM missing")
      .all()
      .catch((e: Error) => e.message);
    await db.prepare('CREATE TABLE IF NOT EXISTS "lock" ("id" TEXT PRIMARY KEY)').all();
    expect(await failing).toMatch(/no such table: missing/);
    expect(await db.prepare('SELECT "id" FROM "lock"').all()).toMatchObject({ results: [] });
  });

  it("errors carry D1's messages; BLOBs round-trip", async () => {
    const db = setup();
    await expect(db.prepare("SELEC nope").all()).rejects.toThrow(/D1_ERROR|syntax/i);
    await db.exec("CREATE TABLE b (data BLOB)");
    await db
      .prepare("INSERT INTO b VALUES (?)")
      .bind(new Uint8Array([1, 2, 3]))
      .run();
    const row = await db.prepare("SELECT data FROM b").first<{ data: number[] }>();
    expect(row?.data).toEqual([1, 2, 3]);
  });
});
