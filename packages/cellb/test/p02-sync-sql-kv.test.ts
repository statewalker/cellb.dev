import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { describe, expect, it, vi } from "vitest";
import { NodeSqliteDriver } from "../src/adapters/node-sqlite.js";
import type { OpenCellSql } from "../src/index.js";
import { wasmMemoryOpener } from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";
import { probeRuntime as baseProbeRuntime } from "./helpers.js";

// P04a: the same storage suite runs against every SyncSqlDriver.
const sqlite3 = await (sqlite3InitModule as any)({ print() {}, printErr() {} });
const drivers: [string, () => OpenCellSql][] = [
  ["node:sqlite", () => nodeSqliteOpener()],
  ["sqlite-wasm (oo1)", () => wasmMemoryOpener(sqlite3 as any)],
];

describe.each(drivers)("P02 [%s]", (_name, opener) => {
  const probeRuntime = (o: Parameters<typeof baseProbeRuntime>[0] = {}) =>
    baseProbeRuntime({ openSql: opener(), ...o });
  describe("synchronous SQL (ctx.storage.sql)", () => {
    it("exec returns a CF-shaped cursor: toArray / one / raw / columnNames / rowsWritten", async () => {
      const { inObject } = probeRuntime();
      const r = await inObject("s", (ctx) => {
        const { sql } = ctx.storage;
        sql.exec("CREATE TABLE t (a INTEGER, b TEXT, c BLOB)");
        const ins = sql.exec(
          "INSERT INTO t VALUES (?, ?, ?), (?, ?, ?)",
          1,
          "x",
          new Uint8Array([1, 2]).buffer,
          2,
          "y",
          null,
        );
        const c = sql.exec("SELECT a, b, c FROM t ORDER BY a");
        return {
          written: ins.rowsWritten,
          cols: c.columnNames,
          rows: c.toArray(),
          one: sql.exec("SELECT count(*) AS n FROM t").one(),
          raw: [...sql.exec("SELECT a FROM t ORDER BY a").raw()],
          end: Object.keys(sql.exec("SELECT 1 WHERE 0").next()), // as workerd: no `value` key
        };
      });
      expect(r.written).toBe(2);
      expect(r.cols).toEqual(["a", "b", "c"]);
      expect(r.rows[0].c).toBeInstanceOf(ArrayBuffer); // BLOBs come back as ArrayBuffer like workerd
      expect(new Uint8Array(r.rows[0].c as ArrayBuffer)).toEqual(new Uint8Array([1, 2]));
      expect(r.one).toEqual({ n: 2 });
      expect(r.raw).toEqual([[1], [2]]);
      expect(r.end).toEqual(["done"]);
    });

    it("one() throws on zero or many rows; multi-statement scripts run without bindings", async () => {
      const { inObject } = probeRuntime();
      await inObject("m", (ctx) => {
        ctx.storage.sql.exec(
          "CREATE TABLE a (x); CREATE TABLE b (y); INSERT INTO a VALUES (1); INSERT INTO a VALUES (2);",
        );
        expect(() => ctx.storage.sql.exec("SELECT * FROM b").one()).toThrow(/no results/);
        expect(() => ctx.storage.sql.exec("SELECT * FROM a").one()).toThrow(/multiple/);
      });
    });

    it('a double-quoted name that is no column is a string ("foo"), as on celld and workerd', async () => {
      const { inObject } = probeRuntime();
      const r = await inObject("q", (ctx) => {
        ctx.storage.sql.exec("CREATE TABLE t (foo TEXT); INSERT INTO t VALUES ('column')");
        return {
          literal: ctx.storage.sql.exec('SELECT "bar" AS v').one(),
          column: ctx.storage.sql.exec('SELECT "foo" AS v FROM t').one(),
        };
      });
      expect(r).toEqual({ literal: { v: "bar" }, column: { v: "column" } });
    });

    it("rejects SQL-level transactions and access to internal _cf_ tables", async () => {
      const { inObject } = probeRuntime();
      await inObject("g", (ctx) => {
        // workerd's wording (conformance/projects/storage-details)
        expect(() => ctx.storage.sql.exec("BEGIN")).toThrow(
          /^To execute a transaction, please use the state.storage.transaction\(\)/,
        );
        expect(() => ctx.storage.sql.exec("SAVEPOINT x")).toThrow(/To execute a transaction/);
        // SQLite's own words: no such table until the KV API has made it, then refused.
        expect(() => ctx.storage.sql.exec("SELECT * FROM _cf_KV")).toThrow(
          "no such table: _cf_KV: SQLITE_ERROR",
        );
        ctx.storage.kv.put("k", 1);
        expect(() => ctx.storage.sql.exec("SELECT * FROM _cf_KV")).toThrow(
          /^access to _cf_KV\.(scope|key) is prohibited: SQLITE_AUTH$/,
        );
      });
    });

    it("refuses sqlite_*() functions and unknown virtual-table modules, as workerd's authorizer", async () => {
      const { inObject } = probeRuntime();
      const r = await inObject("auth", (ctx) => {
        const { sql } = ctx.storage;
        expect(() => sql.exec("SELECT sqlite_version()")).toThrow(
          /not authorized to use function: sqlite_version/,
        );
        expect(() => sql.exec("CREATE VIRTUAL TABLE v USING fts5abcd(id)")).toThrow(
          /not authorized/,
        );
        sql.exec("CREATE VIRTUAL TABLE f USING fts5(body)");
        ctx.storage.kv.put("k", 1);
        // A double-quoted name compared with a value is a string: no table is read.
        return {
          literal: sql.exec("SELECT 'sqlite_version()' AS v").one(),
          tables: sql
            .exec(
              'SELECT name FROM sqlite_master WHERE type = "table" AND name NOT LIKE "_cf_%" AND name != "_cf_KV" AND name = "f"',
            )
            .toArray(),
        };
      });
      expect(r).toEqual({ literal: { v: "sqlite_version()" }, tables: [{ name: "f" }] });
    });

    it("transactionSync rolls back on throw and nests", async () => {
      const { inObject } = probeRuntime();
      const rows = await inObject("t", (ctx) => {
        const { sql } = ctx.storage;
        sql.exec("CREATE TABLE t (x)");
        ctx.storage.transactionSync(() => {
          sql.exec("INSERT INTO t VALUES (1)");
          expect(() =>
            ctx.storage.transactionSync(() => {
              sql.exec("INSERT INTO t VALUES (2)");
              throw new Error("inner");
            }),
          ).toThrow("inner");
          sql.exec("INSERT INTO t VALUES (3)");
        });
        return sql
          .exec("SELECT x FROM t ORDER BY x")
          .toArray()
          .map((r: any) => r.x);
      });
      expect(rows).toEqual([1, 3]);
    });

    it("async KV and alarm writes inside transactionSync() roll back with it, as workerd's", async () => {
      const { inObject } = probeRuntime();
      const r = await inObject("tx-async", async (ctx) => {
        expect(() =>
          ctx.storage.transactionSync(() => {
            ctx.storage.put("foo", 123);
            ctx.storage.setAlarm(Date.now() + 86_400_000);
            throw new Error("bar");
          }),
        ).toThrow("bar");
        const kept = ctx.storage.transactionSync(() => {
          ctx.storage.put("kept", 1);
          return 7;
        });
        return {
          kept,
          foo: await ctx.storage.get("foo"),
          k: await ctx.storage.get("kept"),
          alarm: await ctx.storage.getAlarm(),
        };
      });
      expect(r).toEqual({ kept: 7, foo: undefined, k: 1, alarm: null });
    });

    it("bookmarks advance, as workerd's local ones; point-in-time recovery is refused", async () => {
      const { inObject } = probeRuntime();
      const r = await inObject("bookmarks", async (ctx) => {
        const s = ctx.storage as any;
        const a: string = await s.getCurrentBookmark();
        await s.waitForBookmark(a);
        const b: string = await s.getCurrentBookmark();
        const refused = await Promise.allSettled([
          s.getBookmarkForTime(Date.now()),
          s.onNextSessionRestoreBookmark(a),
        ]);
        return {
          a,
          b,
          refused: refused.map((x: any) => `${x.reason?.name}: ${x.reason?.message}`),
        };
      });
      expect(r.a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{8}-00000000-0{32}$/);
      expect(r.a < r.b).toBe(true);
      expect(r.refused).toEqual([
        "Error: This Durable Object's storage back-end does not implement point-in-time recovery.",
        "Error: This Durable Object's storage back-end does not implement point-in-time recovery.",
      ]);
    });

    it("reports databaseSize", async () => {
      const { inObject } = probeRuntime();
      const size = await inObject("z", (ctx) => {
        ctx.storage.sql.exec("CREATE TABLE t (x)");
        return ctx.storage.sql.databaseSize;
      });
      expect(size).toBeGreaterThan(0);
    });
  });

  describe("KV over SQL (ctx.storage.kv sync + ctx.storage async)", () => {
    it("sync kv: get/put/delete/list with range options, UTF-8 byte order", async () => {
      const { inObject } = probeRuntime();
      const r = await inObject("k", (ctx) => {
        const kv = ctx.storage.kv;
        for (const k of ["a", "b1", "b2", "b3", "c", "é"]) kv.put(k, k.toUpperCase());
        return {
          get: kv.get("b2"),
          missing: kv.get("zz"),
          del: [kv.delete("c"), kv.delete("c")],
          prefix: [...kv.list({ prefix: "b" })].map(([k]) => k),
          range: [...kv.list({ start: "b1", end: "b3" })].map(([k]) => k),
          after: [...kv.list({ startAfter: "b1", limit: 2 })].map(([k]) => k),
          reverse: [...kv.list({ reverse: true, limit: 2 })].map(([k]) => k),
        };
      });
      expect(r.get).toBe("B2");
      expect(r.missing).toBeUndefined();
      expect(r.del).toEqual([true, false]);
      expect(r.prefix).toEqual(["b1", "b2", "b3"]);
      expect(r.range).toEqual(["b1", "b2"]);
      expect(r.after).toEqual(["b2", "b3"]);
      expect(r.reverse).toEqual(["é", "b3"]);
    });

    it("values round-trip structured-clone types", async () => {
      const { inObject } = probeRuntime();
      const v = {
        d: new Date(1700000000000),
        m: new Map([["x", 1]]),
        s: new Set([1, 2]),
        n: 10n,
        u8: new Uint8Array([9, 8]),
        ab: new Uint8Array([7]).buffer,
        nested: { $t: "not a tag" },
        arr: [1, undefined],
      };
      const back = await inObject("v", async (ctx) => {
        await ctx.storage.put("v", v);
        return ctx.storage.get<any>("v");
      });
      expect(back).toEqual(v);
    });

    it("async API: multi-key get/put/delete, list → Map, no key-count limit (as celld)", async () => {
      const { inObject } = probeRuntime();
      const r = await inObject("a", async (ctx) => {
        await ctx.storage.put({ x: 1, y: 2, z: 3 });
        const many = await ctx.storage.get(["z", "x", "nope"]);
        const deleted = await ctx.storage.delete(["x", "y", "nope"]);
        const listed = await ctx.storage.list();
        let limitErr = "";
        await ctx.storage
          .get(Array.from({ length: 129 }, (_, i) => `k${i}`))
          .catch((e) => (limitErr = e.message));
        return { many: [...many], deleted, listed: [...listed], limitErr };
      });
      expect(r.many).toEqual([
        ["x", 1],
        ["z", 3],
      ]);
      expect(r.deleted).toBe(2);
      expect(r.listed).toEqual([["z", 3]]);
      expect(r.limitErr).toBe(""); // Cloudflare caps at 128 keys; celld does not
    });

    it("async transaction(): commits, explicit rollback(), rollback on throw", async () => {
      const { inObject } = probeRuntime();
      const r = await inObject("tx", async (ctx) => {
        await ctx.storage.transaction(async (txn) => {
          await txn.put("a", 1);
        });
        await ctx.storage.transaction(async (txn) => {
          await txn.put("b", 1);
          txn.rollback();
        });
        await ctx.storage
          .transaction(async (txn) => {
            await txn.put("c", 1);
            throw new Error("x");
          })
          .catch(() => {});
        return [...(await ctx.storage.list()).keys()];
      });
      expect(r).toEqual(["a"]);
    });

    it("async transactions that overlap run one after another: a rollback undoes only its own writes", async () => {
      // Miniflare's D1 object awaits each request's body, then runs it in transaction(): two
      // requests in flight overlapped their transactions, and the one that failed rolled back
      // the other's CREATE TABLE (EmDash 1.5's migration lock table).
      const { inObject } = probeRuntime();
      const r = await inObject("tx-overlap", async (ctx) => {
        const order: string[] = [];
        const failing = ctx.storage
          .transaction(async () => {
            order.push("a:start");
            await new Promise((res) => setTimeout(res, 5));
            ctx.storage.sql.exec("SELECT * FROM missing");
          })
          .catch(() => order.push("a:rolled back"));
        const creating = ctx.storage.transaction(async () => {
          order.push("b:start");
          ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS kept (id TEXT)");
          await Promise.resolve();
        });
        await Promise.all([failing, creating]);
        const tables = ctx.storage.sql
          .exec("SELECT name FROM sqlite_master WHERE name = 'kept'")
          .toArray();
        return { order, kept: tables.length };
      });
      expect(r.kept).toBe(1);
      expect(r.order).toEqual(["a:start", "a:rolled back", "b:start"]);
    });

    it("async transaction(): nests, as in workerd (inner rollback, outer rollback)", async () => {
      const { inObject } = probeRuntime();
      const r = await inObject("tx3", async (ctx) => {
        await ctx.storage.transaction(async (outer) => {
          await outer.put("a", 1);
          await ctx.storage.transaction(async (inner) => {
            await new Promise((res) => setTimeout(res, 1));
            await inner.put("b", 1);
            inner.rollback();
          });
          await ctx.storage.transaction(async (inner) => {
            await new Promise((res) => setTimeout(res, 1));
            await inner.put("c", 1);
          });
        });
        await ctx.storage.transaction(async (outer) => {
          await ctx.storage.transaction(async (inner) => {
            await inner.put("d", 1);
          });
          outer.rollback();
        });
        return [...(await ctx.storage.list()).keys()];
      });
      expect(r).toEqual(["a", "c"]);
    });

    it("async transaction(): one a finished closure starts later does not nest into another's", async () => {
      const { inObject } = probeRuntime();
      let late!: Promise<unknown>;
      await inObject("tx7", (ctx) =>
        ctx.storage.transaction(async () => {
          late = new Promise((res) => setTimeout(res, 10)).then(() =>
            ctx.storage.transaction(async (txn) => {
              await txn.put("late", 1);
            }),
          );
        }),
      );
      await inObject("tx7", (ctx) =>
        ctx.storage
          .transaction(async (txn) => {
            await txn.put("b", 1);
            await new Promise((res) => setTimeout(res, 20)); // the late one comes due meanwhile
            throw new Error("b");
          })
          .catch(() => {}),
      );
      await late;
      const keys = await inObject("tx7", async (ctx) => [...(await ctx.storage.list()).keys()]);
      expect(keys).toEqual(["late"]);
    });

    it("async transaction(): another event's async writes wait for it, and survive its rollback", async () => {
      const { inObject } = probeRuntime();
      const order: string[] = [];
      let wakeB!: () => void;
      const woken = new Promise<void>((res) => (wakeB = res));
      // Event B, delivered first, wakes while event A's transaction is open.
      const b = inObject("tx4", async (ctx) => {
        await woken;
        await ctx.storage.put("b", 1);
        order.push("b written");
      });
      await new Promise((res) => setTimeout(res, 5));
      await inObject("tx4", async (ctx) => {
        await ctx.storage
          .transaction(async (txn) => {
            await txn.put("a", 1);
            wakeB();
            await new Promise((res) => setTimeout(res, 5));
            order.push("a rolls back");
            throw new Error("a");
          })
          .catch(() => {});
      });
      await b;
      const keys = await inObject("tx4", async (ctx) => [...(await ctx.storage.list()).keys()]);
      expect({ order, keys }).toEqual({ order: ["a rolls back", "b written"], keys: ["b"] });
    });

    it("async transaction(): awaits, inside, an op begun outside it (same event, or another event's read)", async () => {
      const { inObject } = probeRuntime();
      await inObject("tx6", (ctx) => ctx.storage.put("x", 1));
      // The same event: a helper that awaits before its write and read.
      const same = await inObject("tx6", async (ctx) => {
        const p = (async () => {
          await null;
          await null;
          await ctx.storage.put("y", 2);
          return ctx.storage.get("x");
        })();
        return ctx.storage.transaction(async () => await p);
      });
      expect(same).toBe(1);
      // Another event's read (a memoized load), awaited inside the transaction.
      let load!: Promise<unknown>;
      let wakeB!: () => void;
      const woken = new Promise<void>((res) => (wakeB = res));
      const b = inObject("tx6", async (ctx) => {
        await woken;
        load = ctx.storage.get("y");
        await load;
      });
      await new Promise((res) => setTimeout(res, 5));
      const other = await inObject("tx6", (ctx) =>
        ctx.storage.transaction(async () => {
          wakeB();
          while (!load) await new Promise((res) => setTimeout(res, 1));
          return load;
        }),
      );
      await b;
      expect(other).toBe(2);
    });

    it("async transaction(): another event's synchronous write warns, once", async () => {
      const { inObject } = probeRuntime();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await inObject("tx5", (ctx) => ctx.storage.sql.exec("CREATE TABLE t (x)"));
        let wakeB!: () => void;
        const woken = new Promise<void>((res) => (wakeB = res));
        let bDone!: () => void;
        const bWrote = new Promise<void>((res) => (bDone = res));
        const b = inObject("tx5", async (ctx) => {
          await woken;
          ctx.storage.sql.exec("SELECT * FROM t"); // a read: no warning
          ctx.storage.sql.exec("INSERT INTO t VALUES (1)");
          ctx.storage.kv.put("k", 1);
          bDone();
        });
        await new Promise((res) => setTimeout(res, 5));
        await inObject("tx5", (ctx) =>
          ctx.storage.transaction(async () => {
            ctx.storage.sql.exec("INSERT INTO t VALUES (0)"); // its own write: no warning
            wakeB();
            await bWrote;
          }),
        );
        await b;
        const ours = warn.mock.calls.filter((c) => String(c[0]).includes("storage.transaction()"));
        expect(ours).toHaveLength(1);
      } finally {
        warn.mockRestore();
      }
    });

    it("deleteAll wipes KV and user tables", async () => {
      const { inObject } = probeRuntime();
      const r = await inObject("da", async (ctx) => {
        ctx.storage.sql.exec("CREATE TABLE t (x)");
        await ctx.storage.put("k", 1);
        await ctx.storage.deleteAll();
        const tables = ctx.storage.sql
          .exec("SELECT name FROM sqlite_master WHERE type='table' AND name='t'")
          .toArray();
        return { k: await ctx.storage.get("k"), tables };
      });
      expect(r).toEqual({ k: undefined, tables: [] });
    });
  });
});

describe("P02 implicit transaction (node:sqlite file, observed from a 2nd connection)", () => {
  it("implicit transaction: writes become visible to other connections only after the turn ends", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cells-"));
    const { inObject } = baseProbeRuntime({ openSql: nodeSqliteOpener(dir) });
    const seen = await inObject("i", async (ctx) => {
      // Flat (celld's format) or where workerd serve keeps it (workerd's, `<uniqueKey>/<id>`).
      const file = readdirSync(dir, { recursive: true, encoding: "utf8" })
        .map((f) => join(dir, f))
        .find((f) => f.endsWith(`${ctx.id.toString()}.sqlite`)) as string;
      // The implicit transaction commits after the current turn of the event loop (as workerd),
      // so the writes of several microtasks share one commit.
      const turn = () => new Promise((r) => setImmediate(r));
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS t (x)");
      await turn(); // commit schema
      const spy = new NodeSqliteDriver(file);
      ctx.storage.sql.exec("INSERT INTO t VALUES (1)");
      await Promise.resolve(); // a microtask: still the same transaction
      ctx.storage.sql.exec("INSERT INTO t VALUES (2)");
      const before = spy.exec("SELECT count(*) AS n FROM t", []).rows[0][0];
      await turn(); // the turn ends → implicit COMMIT
      const after = spy.exec("SELECT count(*) AS n FROM t", []).rows[0][0];
      spy.close();
      return { before, after };
    });
    expect(seen).toEqual({ before: 0, after: 2 });
  });
});
