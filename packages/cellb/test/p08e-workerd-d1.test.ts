import { describe, expect, it } from "vitest";
import { D1DatabaseObject, makeD1Binding } from "../src/bindings/d1.js";
import { createCellRuntime, runInDurableObject } from "../src/index.js";
import { simulatorFetcher } from "../src/miniflare-compat/simulator-fetcher.js";
import { nodeSqliteOpener } from "../src/node.js";

// D1 as `workerd serve` runs it (statewalker/cellb.dev#274): workerd's d1-api.ts client over
// workerd's own D1 object (src/workerd/server/d1/d1.js), not Miniflare's simulator.
function setup() {
  const rt = createCellRuntime({
    worker: { D1DatabaseObject, default: {} },
    durableObjects: { D1_OBJECTS: { className: "D1DatabaseObject" } },
    openSql: nodeSqliteOpener(),
  });
  // biome-ignore lint/suspicious/noExplicitAny: the d1-api.ts client is untyped JS
  const db = makeD1Binding({ fetcher: simulatorFetcher(rt.env.D1_OBJECTS as never, "db") }) as any;
  return { db, rt };
}

describe("P08e D1 answers as workerd serve's", () => {
  it("exec splits on newlines, as D1 does", async () => {
    const { db } = setup();
    await expect(db.exec("CREATE TABLE t (\n  a\n)")).rejects.toThrow(
      "D1_EXEC_ERROR: Error in line 1: CREATE TABLE t (: incomplete input: SQLITE_ERROR",
    );
    expect(await db.exec("CREATE TABLE t (a);\nINSERT INTO t VALUES (1);")).toMatchObject({
      count: 2,
    });
  });

  it("meta is workerd's", async () => {
    const { db } = setup();
    await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    const w = await db.prepare("INSERT INTO t (v) VALUES (?)").bind("x").run();
    expect(w.meta).toMatchObject({
      served_by: "workerd",
      served_by_primary: true,
      total_attempts: 1,
      timings: { sql_duration_ms: 0 },
      changes: 1,
      last_row_id: 1,
      changed_db: true,
      rows_written: 1,
    });
    expect(w.meta.served_by_region).toBeUndefined();
    const r = await db.prepare("SELECT v FROM t").run();
    expect(r.meta).toMatchObject({ changes: 0, last_row_id: 1, changed_db: false, rows_read: 1 });
  });

  it("refuses what a Durable Object refuses, worded as workerd", async () => {
    const { db } = setup();
    await expect(db.exec("BEGIN")).rejects.toThrow(
      "D1_EXEC_ERROR: Error in line 1: BEGIN: To execute a transaction, please use the state.storage.transaction() or state.storage.transactionSync() APIs",
    );
    await expect(db.prepare("ATTACH DATABASE 'x.db' AS x").run()).rejects.toThrow(
      /^D1_ERROR: not authorized: SQLITE_AUTH$/,
    );
    await expect(db.prepare("CREATE TEMP TABLE tt (a)").run()).rejects.toThrow(
      /^D1_ERROR: not authorized: SQLITE_AUTH$/,
    );
    await expect(db.prepare("VACUUM").run()).rejects.toThrow(
      /^D1_ERROR: cannot VACUUM from within a transaction: SQLITE_ERROR$/,
    );
    await db.exec("CREATE TABLE u (id INTEGER PRIMARY KEY)");
    await expect(db.batch([db.prepare("INSERT INTO u VALUES (1), (1)")])).rejects.toThrow(
      /^D1_ERROR: UNIQUE constraint failed: u\.id: SQLITE_CONSTRAINT/,
    );
    await expect(db.prepare("SELECT * FROM missing").all()).rejects.toThrow(
      /^D1_ERROR: no such table: missing: SQLITE_ERROR$/,
    );
  });

  it("bookmarks: the time and a count, only to a session that sends one", async () => {
    const { db } = setup();
    const session = db.withSession("first-unconstrained");
    await session.prepare("SELECT 1").run();
    expect(session.getBookmark()).toMatch(/^[0-9a-f]{12}-00000001$/);
    await session.prepare("SELECT 1").run();
    expect(session.getBookmark()).toMatch(/^[0-9a-f]{12}-00000002$/);
  });

  it("reads a database Miniflare's simulator stored: the tables are the object's own", async () => {
    const { db, rt } = setup();
    const stub = (rt.env.D1_OBJECTS as never as { getByName(n: string): never }).getByName("db");
    await runInDurableObject(stub, async (_o, ctx) => {
      ctx.storage.sql.exec("CREATE TABLE old (v TEXT)");
      ctx.storage.sql.exec("INSERT INTO old VALUES ('kept')");
    });
    expect(await db.prepare("SELECT v FROM old").first("v")).toBe("kept");
  });
});
