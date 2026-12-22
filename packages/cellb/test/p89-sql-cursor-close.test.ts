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
// workerd's message (util/sqlite.c++ dbErrorMessage(): SQLite's own, then the code).
const LOCKED = /^database table is locked: SQLITE_LOCKED$/;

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
  it("rowsRead runs one row ahead of the rows taken, as workerd's stepping", () =>
    withSql((sql) => {
      setUp(sql);
      const cursor = sql.exec("SELECT id FROM big ORDER BY id") as Cursor & { rowsRead: number };
      expect(cursor.rowsRead).toBe(1);
      cursor.next();
      cursor.next();
      expect(cursor.rowsRead).toBe(3);
      cursor.close();
      expect(cursor.rowsRead).toBe(3);
      const all = sql.exec("SELECT id FROM big") as Cursor & { rowsRead: number };
      all.toArray();
      expect(all.rowsRead).toBe(4);
    }));

  it("a query's second exec() reuses its statement unless a cursor still holds it", () =>
    withSql((sql) => {
      setUp(sql);
      type Cached = Cursor & { reusedCachedQueryForTest: boolean };
      const q = "SELECT id FROM big ORDER BY id";
      const first = sql.exec(q) as Cached;
      expect(first.reusedCachedQueryForTest).toBe(false);
      first.next();
      expect((sql.exec(q) as Cached).reusedCachedQueryForTest).toBe(false); // a one-off
      first.close();
      expect((sql.exec(q) as Cached).reusedCachedQueryForTest).toBe(true);
    }));

  it("a SELECT failing in a later row gives the rows before it, then fails at that step", () =>
    withSql((sql) => {
      setUp(sql);
      const cursor = sql.exec(
        "SELECT CASE WHEN id = 3 THEN json('not json') ELSE id END AS v FROM big ORDER BY id",
      );
      expect(cursor.next()).toEqual({ done: false, value: { v: 1 } });
      // The second next() steps into the third row, as workerd's does.
      expect(() => cursor.next()).toThrow(/malformed JSON/);
      expect(() => sql.exec("DROP INDEX other_v")).toThrow(LOCKED);
      cursor.close();
      expect(cursor.next()).toEqual({ done: true });
      sql.exec("DROP INDEX other_v");
      // A first row that fails fails exec() itself.
      expect(() => sql.exec("SELECT json('not json') FROM big")).toThrow(/malformed JSON/);
    }));

  it("a cursor used from another Durable Object throws, as workerd's I/O objects", async () => {
    const rt = createCellRuntime({
      worker: { O, default: {} },
      durableObjects: { O: { className: "O" } },
      openSql: nodeSqliteOpener(),
    });
    const ns = rt.env.O as { getByName(n: string): Parameters<typeof runInDurableObject>[0] };
    let stashed: Cursor | undefined;
    try {
      await runInDurableObject(ns.getByName("owner"), async (_o, ctx) => {
        const sql = ctx.storage.sql as Sql;
        setUp(sql);
        stashed = sql.exec("SELECT id FROM big ORDER BY id");
        stashed.next();
      });
      await runInDurableObject(ns.getByName("other"), async () => {
        const cursor = stashed as Cursor;
        expect(() => cursor.next()).toThrow(
          /^Cannot perform I\/O on behalf of a different Durable Object\./,
        );
        expect(() => cursor.close()).toThrow(/different Durable Object/);
        expect(() => cursor[Symbol.dispose]()).toThrow(/different Durable Object/);
      });
      await runInDurableObject(ns.getByName("owner"), async (_o, ctx) => {
        (stashed as Cursor).close();
        (ctx.storage.sql as Sql).exec("DROP INDEX other_v");
      });
    } finally {
      await rt.close();
    }
  });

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
