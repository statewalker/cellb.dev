import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { createCellRuntime, DurableObject, runInDurableObject } from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";

// statewalker/cellb.dev#338: a cursor that has started stepping holds its statement open, as in
// workerd and celld, so a DROP fails meanwhile; close(), `using` and reading to the end release it.

class O extends DurableObject {}
setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
const LOCKED = /SQL error: step SQL cursor: database table is locked/;

type Cursor = Iterator<Record<string, unknown>> &
  Iterable<Record<string, unknown>> & {
    raw(): IterableIterator<unknown[]>;
    toArray(): Record<string, unknown>[];
    one(): Record<string, unknown>;
    close(): void;
    [Symbol.dispose](): void;
  };
type Sql = { exec(q: string, ...b: unknown[]): Cursor };

async function withSql(fn: (sql: Sql) => void) {
  const rt = createCellRuntime({
    worker: { O, default: {} },
    durableObjects: { O: { className: "O" } },
    openSql: nodeSqliteOpener(),
  });
  const ns = rt.env.O as { getByName(n: string): Parameters<typeof runInDurableObject>[0] };
  try {
    await runInDurableObject(ns.getByName("a"), async (_o, ctx) => fn(ctx.storage.sql as Sql));
  } finally {
    await rt.close();
  }
}

function setUp(sql: Sql) {
  sql.exec("CREATE TABLE big (id INTEGER PRIMARY KEY)");
  sql.exec("INSERT INTO big VALUES (1), (2), (3), (4)");
  sql.exec("CREATE TABLE other (v INTEGER)");
  sql.exec("CREATE INDEX other_v ON other (v)");
}

describe("P89 SqlStorageCursor.close() and the lock of an open cursor", () => {
  it("a DROP fails while a stepped cursor is open, and succeeds once it is closed", () =>
    withSql((sql) => {
      setUp(sql);
      const cursor = sql.exec("SELECT id FROM big ORDER BY id");
      cursor.next();
      expect(() => sql.exec("DROP INDEX other_v")).toThrow(LOCKED);
      expect(() => sql.exec("DROP TABLE other")).toThrow(LOCKED);
      // Other statements run meanwhile.
      sql.exec("INSERT INTO other VALUES (1)");
      cursor.close();
      sql.exec("DROP INDEX other_v");
      sql.exec("DROP TABLE other");
    }));

  it("a cursor not yet stepped, or read to the end, does not lock", () =>
    withSql((sql) => {
      setUp(sql);
      const unread = sql.exec("SELECT id FROM big");
      const all = sql.exec("SELECT id FROM big");
      expect(all.toArray()).toHaveLength(4);
      const last = sql.exec("SELECT id FROM big ORDER BY id");
      for (const _ of last.raw());
      sql.exec("DROP INDEX other_v");
      expect(unread.toArray()).toHaveLength(4);
    }));

  it("`using` releases the cursor on break and on throw", () =>
    withSql((sql) => {
      setUp(sql);
      {
        using cursor = sql.exec("SELECT id FROM big ORDER BY id");
        for (const row of cursor.raw()) if (row[0] === 2) break;
      }
      sql.exec("DROP INDEX other_v");
      expect(() => {
        using cursor = sql.exec("SELECT id FROM big ORDER BY id");
        cursor.next();
        throw new Error("stop");
      }).toThrow(/^stop$/);
      sql.exec("DROP TABLE other");
    }));

  it("a closed cursor reads as done, and closing again does nothing", () =>
    withSql((sql) => {
      setUp(sql);
      const cursor = sql.exec("SELECT id FROM big ORDER BY id");
      cursor.next();
      cursor.close();
      expect(cursor.next()).toEqual({ done: true });
      expect(cursor.toArray()).toEqual([]);
      expect([...cursor.raw()]).toEqual([]);
      expect(() => cursor.one()).toThrow(/got no results/);
      cursor.close();
      cursor[Symbol.dispose]();
    }));

  it("a DROP of an object that does not exist is not refused as locked", () =>
    withSql((sql) => {
      setUp(sql);
      const cursor = sql.exec("SELECT id FROM big ORDER BY id");
      cursor.next();
      sql.exec("DROP TABLE IF EXISTS missing");
      expect(() => sql.exec("DROP TABLE missing")).toThrow(/no such table/);
      cursor.close();
    }));
  it("a cursor dropped unfinished releases its statement once collected, as workerd's", async () => {
    const rt = createCellRuntime({
      worker: { O, default: {} },
      durableObjects: { O: { className: "O" } },
      openSql: nodeSqliteOpener(),
    });
    const ns = rt.env.O as { getByName(n: string): Parameters<typeof runInDurableObject>[0] };
    const stub = ns.getByName("gc");
    try {
      await runInDurableObject(stub, async (_o, ctx) => {
        const sql = ctx.storage.sql as Sql;
        setUp(sql);
        (() => sql.exec("SELECT id FROM big ORDER BY id").next())();
        expect(() => sql.exec("DROP INDEX other_v")).toThrow(LOCKED);
      });
      // Collected between events, as an object's later request would find it.
      for (let i = 0; i < 5; i++) {
        gc();
        await new Promise((r) => setTimeout(r, 0));
      }
      await runInDurableObject(stub, async (_o, ctx) => {
        (ctx.storage.sql as Sql).exec("DROP INDEX other_v");
      });
    } finally {
      await rt.close();
    }
  });
});
