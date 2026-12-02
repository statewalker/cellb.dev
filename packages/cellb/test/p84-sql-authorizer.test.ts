import { describe, expect, it } from "vitest";
import {
  createCellRuntime,
  DurableObject,
  runInDurableObject,
  wasmMemoryOpener,
} from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";

// statewalker/cellb.dev#281: ctx.storage.sql refuses what workerd's SQLite authorizer refuses
// (util/sqlite.c++'s pragma allow-list, as its sql-test.js checks it), with workerd's error.

class O extends DurableObject {}
const sqlite = async () =>
  // biome-ignore lint/suspicious/noExplicitAny: the module's init is untyped here
  ((await import("@sqlite.org/sqlite-wasm")).default as any)({ print() {}, printErr() {} });

type Sql = { exec(q: string): Iterable<Record<string, unknown>> };
async function withSql(
  openSql: Parameters<typeof createCellRuntime>[0]["openSql"],
  fn: (sql: Sql) => void,
) {
  const rt = createCellRuntime({
    worker: { O, default: {} },
    durableObjects: { O: { className: "O" } },
    openSql,
  });
  const ns = rt.env.O as { getByName(n: string): Parameters<typeof runInDurableObject>[0] };
  await runInDurableObject(ns.getByName("a"), async (_o, ctx) => fn(ctx.storage.sql as Sql));
  await rt.close();
}

const REFUSED = [
  // the issue's statements, refused by the real workerd 1.20261129.1
  "PRAGMA auto_vacuum",
  "PRAGMA auto_vacuum = 2",
  "PRAGMA freelist_count",
  "PRAGMA incremental_vacuum",
  "PRAGMA page_count",
  // sql-test.js
  "PRAGMA hard_heap_limit = 1024",
  "PRAGMA data_version = 5",
  "PRAGMA max_page_count = 65536",
  "PRAGMA page_size = 8192",
  "PRAGMA defer_foreign_keys = abcd",
  'PRAGMA defer_foreign_keys = "foo"',
  // what would change how the file is kept
  "PRAGMA journal_mode = DELETE",
  "PRAGMA journal_mode",
  "PRAGMA locking_mode = NORMAL",
  "PRAGMA writable_schema = 1",
  "PRAGMA temp.table_info(t)",
  "SELECT * FROM pragma_page_count",
  "SELECT * FROM pragma_journal_mode()",
  "PRAGMA table_info(t); PRAGMA page_count",
  // quoted names and schemas, EXPLAIN, arguments to a pragma that takes none (gate review)
  'PRAGMA "page_count"',
  "PRAGMA [page_count]",
  'PRAGMA "main".page_count',
  "PRAGMA `auto_vacuum` = 2",
  'PRAGMA "user_version" = 9',
  "EXPLAIN PRAGMA page_count",
  "PRAGMA data_version(5)",
  "PRAGMA defer_foreign_keys(abcd)",
  'SELECT * FROM "pragma_page_count"',
];

const ALLOWED: [string, unknown][] = [
  ["PRAGMA data_version", undefined],
  ["pragma quick_check;", [{ quick_check: "ok" }]],
  ["PRAGMA quick_check(1)", [{ quick_check: "ok" }]],
  ["PRAGMA quick_check(t)", [{ quick_check: "ok" }]],
  ["PRAGMA table_info(t)", undefined],
  ["PRAGMA main.table_info(t)", undefined],
  ["PRAGMA table_xinfo(t)", undefined],
  ["PRAGMA index_list(t)", []],
  ["PRAGMA foreign_key_list(t)", []],
  ["PRAGMA foreign_key_check", []],
  ["PRAGMA table_list", undefined],
  ["PRAGMA optimize", []],
  ["PRAGMA optimize(-1)", undefined],
  ["PRAGMA optimize=0x10002", []],
  ["PRAGMA foreign_keys = ON", []],
  // A no-op inside the event's transaction (SQLite's rule), but allowed.
  ["PRAGMA foreign_keys", undefined],
  ["PRAGMA defer_foreign_keys = 'true'", []],
  ['PRAGMA defer_foreign_keys = "0"', []],
  ["PRAGMA defer_foreign_keys =   tRuE   ", []],
  ["PRAGMA case_sensitive_like = TRUE", []],
  ["PRAGMA recursive_triggers = no", []],
  ["SELECT name FROM pragma_table_info('t')", [{ name: "x" }]],
  ["SELECT count(*) n FROM pragma_table_list WHERE name = 't'", [{ n: 1 }]],
  // `= name` as `(name)` (Miniflare's D1 export runs PRAGMA table_info=<table>), and comments
  ["PRAGMA table_info=t", undefined],
  ["PRAGMA table_info = 't'", undefined],
  ["PRAGMA foreign_keys = ON -- a note", []],
  ["PRAGMA /* x */ table_info(t)", undefined],
  // the application's own names that start with pragma_, and a ; inside a quoted identifier
  ["CREATE TABLE pragma_stuff (pragma_size INTEGER)", []],
  ["SELECT pragma_size FROM pragma_stuff", []],
  ['SELECT 1 AS "x;PRAGMA page_count"', [{ "x;PRAGMA page_count": 1 }]],
];

for (const [driver, open] of [
  ["node:sqlite", async () => nodeSqliteOpener()],
  ["SQLite WASM", async () => wasmMemoryOpener(await sqlite())],
] as const) {
  describe(`P84 ctx.storage.sql's authorizer (${driver})`, () => {
    it("refuses what workerd refuses, with its error", async () => {
      await withSql(await open(), (sql) => {
        sql.exec("CREATE TABLE t (x)");
        for (const q of REFUSED)
          expect(() => [...sql.exec(q)], q).toThrow(/not authorized: SQLITE_AUTH/);
      });
    });

    it("runs the pragmas workerd allows", async () => {
      await withSql(await open(), (sql) => {
        sql.exec("CREATE TABLE t (x)");
        for (const [q, rows] of ALLOWED) {
          const got = [...sql.exec(q)];
          if (rows !== undefined) expect(got, q).toEqual(rows);
        }
      });
    });

    it("leaves a malformed value to SQLite's own error", async () => {
      await withSql(await open(), (sql) => {
        expect(() => [...sql.exec("PRAGMA defer_foreign_keys = 'yes")]).toThrow(
          /unrecognized token/,
        );
      });
    });
  });
}
