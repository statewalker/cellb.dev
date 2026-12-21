/**
 * D1 as `workerd serve` runs it: workerd's binding client (`cloudflare-internal:d1-api`,
 * vendored unchanged as `makeD1Binding`) over workerd's own D1 object, ported here from
 * workerd v1.20261217.1 `src/workerd/server/d1/d1.js` (Apache-2.0) with its fetch protocol
 * (POST /query and /execute) served by the object itself.
 *
 * A database is one Durable Object (`getByName(database_id)` in the fleet-wide namespace
 * `cells:v1:d1:__D1Database`) whose SQLite database is the application's: the tables live in
 * the object's own database, as they did under Miniflare's simulator (which celld and earlier
 * CellB ran), so databases stored by either read as they were. Each call runs its statements in
 * one transaction (a failure rolls back all of them); the object refuses what a Durable Object
 * refuses (BEGIN, SAVEPOINT, ATTACH, TEMP objects), worded as workerd's SQLite errors
 * (`<message>: SQLITE_<code>`). There is one copy, the primary; a bookmark is the time and a
 * count, answered only to a call that sends one.
 */
import { DurableObject } from "../core/durable-object.js";
import { splitSqlStatements } from "../core/sql-split.js";
import { makeD1Binding } from "../miniflare-compat/vendored.js";

export { makeD1Binding };

const BOOKMARK = "x-cf-d1-session-commit-token";
const EXPORT = "PRAGMA miniflare_d1_export(?,?,?);";

interface Query {
  sql: string;
  params?: unknown[];
}

// biome-ignore lint/suspicious/noExplicitAny: ctx.storage.sql, as workerd's d1.js uses it
type Sql = any;

const isExport = (queries: Query[]) =>
  queries.length === 1 && queries[0].sql === EXPORT && (queries[0].params?.length ?? 0) >= 2;

const hex = (n: number, width: number) => n.toString(16).padStart(width, "0");

/** workerd's D1 object (d1.js `D1Database`), reached over fetch by the d1-api.ts client. */
export class D1DatabaseObject extends DurableObject {
  #calls = 0;

  /**
   * Runs `queries` in one transaction. Answers {results, bookmark}, or throws the first error;
   * the bookmark only if `bookmarked`.
   */
  run(queries: Query[], bookmarked: boolean) {
    const work = queries
      .map((q) => [q, end(q.sql)] as const)
      .filter(([, at]) => at)
      .map(([q, at]) => [q, at] as [Query, number]);
    if (work.length === 0) throw new Error("No SQL statements detected.");
    const sql = this.ctx.storage.sql as Sql;
    const results = this.ctx.storage.transactionSync(() =>
      work.map(([q, at]) => statement(sql, q, at)),
    );
    const bookmark = bookmarked ? `${hex(Date.now(), 12)}-${hex(++this.#calls, 8)}` : undefined;
    return { results, bookmark };
  }

  dump(noSchema: unknown, noData: unknown, ...tables: string[]): string[] {
    const options = { noSchema: !!noSchema, noData: !!noData, tables };
    return [...dumpSql(this.ctx.storage.sql as Sql, options)];
  }

  /** d1.js's entrypoint `fetch`, answered by the database's object itself. */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method !== "POST" || (path !== "/query" && path !== "/execute")) {
      return Response.json({ error: "Not found" }, { status: 404 });
    }
    const rowsAndColumns = url.searchParams.get("resultsFormat") === "ROWS_AND_COLUMNS";
    try {
      const body = await request.json();
      const queries = (Array.isArray(body) ? body : [body]) as Query[];
      if (isExport(queries)) {
        const dump = this.dump(...((queries[0].params ?? []) as [unknown, unknown]));
        return Response.json([{ success: true, results: [dump], meta: {} }]);
      }
      const { results, bookmark } = this.run(queries, !!request.headers.get(BOOKMARK)?.trim());
      const answers = results.map(({ columns, rows, meta }) => ({
        success: true,
        results: rowsAndColumns ? { columns, rows } : objects(columns, rows),
        meta,
      }));
      return Response.json(answers, {
        headers: bookmark ? { [BOOKMARK]: bookmark } : {},
      });
    } catch (e) {
      return Response.json({ success: false, error: String((e as Error)?.message ?? e) });
    }
  }
}

// Ported from workers-sdk c46d179e, packages/miniflare/src/workers/d1/dumpSql.ts, as d1.js
// ports it: SQLite's shell.c.in `.dump`, as `wrangler d1 export --local` expects.
function* dumpSql(
  db: Sql,
  { noSchema, noData, tables: only }: { noSchema: boolean; noData: boolean; tables: string[] },
): Generator<string> {
  yield "PRAGMA defer_foreign_keys=TRUE;";
  const filter = new Set(only);
  const tables = db.exec(`
    SELECT name, type, sql
      FROM sqlite_schema AS o
    WHERE (true) AND type=='table'
      AND sql NOT NULL
    ORDER BY tbl_name='sqlite_sequence', rowid;
  `);
  for (const { name: table, sql } of [...tables] as { name: string; sql: string }[]) {
    if (filter.size > 0 && !filter.has(table)) continue;
    if (table === "sqlite_sequence") {
      if (!noSchema) yield "DELETE FROM sqlite_sequence;";
    } else if (table.match(/^sqlite_stat./)) {
      if (!noSchema) yield "ANALYZE sqlite_schema;";
    } else if (sql.startsWith("CREATE VIRTUAL TABLE")) {
      throw new Error("D1 Export error: cannot export databases with Virtual Tables (fts5)");
    } else if (table.startsWith("_cf_") || table.startsWith("sqlite_")) {
      continue;
    } else if (!noSchema) {
      yield sql.match(/CREATE TABLE ['"].*/)
        ? `CREATE TABLE IF NOT EXISTS ${sql.substring(13)};`
        : `${sql};`;
    }
    if (noData) continue;
    const columns = [...db.exec(`PRAGMA table_info=${escapeId(table)}`)] as { name: string }[];
    const names = columns.map((c) => escapeId(c.name)).join(",");
    const select = `SELECT ${names} FROM ${escapeId(table)};`;
    for (const row of db.exec(select).raw() as unknown[][]) {
      const cells = row.map((cell) => {
        if (cell === null) return "NULL";
        if (typeof cell === "number") {
          if (!Number.isFinite(cell)) return cell > 0 ? "9e999" : "-9e999";
          return cell;
        }
        if (typeof cell === "string") return quote(cell);
        const bytes = [...new Uint8Array(cell as ArrayBuffer)].map((b) =>
          b.toString(16).padStart(2, "0"),
        );
        return `X'${bytes.join("")}'`;
      });
      yield `INSERT INTO ${escapeId(table)} (${names}) VALUES(${cells.join(",")});`;
    }
  }
  if (noSchema) return;
  const rest = db.exec(
    "SELECT name, sql FROM sqlite_schema AS o WHERE (true) AND sql NOT NULL " +
      "  AND type IN ('index', 'trigger', 'view') ORDER BY type COLLATE NOCASE",
  );
  for (const { name, sql } of rest as Iterable<{ name: string; sql: string }>) {
    if (filter.size > 0 && !filter.has(name)) continue;
    yield `${sql};`;
  }
}

// shell.c.in's output_quoted_escaped_string.
function quote(text: string): string {
  let lf = false;
  let cr = false;
  let out = `'${text.replace(/'|(\n)|(\r)/g, (_, n, r) => {
    if (n) {
      lf = true;
      return "\\n";
    }
    if (r) {
      cr = true;
      return "\\r";
    }
    return "''";
  })}'`;
  if (cr) out = `replace(${out},'\\r',char(13))`;
  if (lf) out = `replace(${out},'\\n',char(10))`;
  return out;
}

const escapeId = (id: string) => `"${id.replace(/"/g, '""')}"`;

/**
 * The end of the last statement in `text`. SQLite refuses trailing comments and semicolons,
 * and text that is only those; D1 does not.
 */
function end(text: string): number {
  let last = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "-" && text[i + 1] === "-") {
      i = text.indexOf("\n", i);
      if (i < 0) break;
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
      if (i === 0) break;
    } else if ("'\"`[".includes(c)) {
      i = text.indexOf(c === "[" ? "]" : c, i + 1);
      if (i < 0) return text.length;
      last = i + 1;
    } else if (!/[\s;]/.test(c)) {
      last = i + 1;
    }
  }
  return last;
}

/** `text` up to `at`, the end of its last statement. */
function statement(sql: Sql, { sql: text, params }: Query, at: number) {
  const query = text.slice(0, at);
  refuseAsWorkerd(query);
  const size = sql.databaseSize;
  const [total, lastRowId] = counters(sql);
  const values = (params ?? []).map((p) => (Array.isArray(p) ? new Uint8Array(p).buffer : p));
  let cursor: Sql;
  let rows: unknown[][];
  try {
    cursor = sql.exec(query, ...values);
    rows = Array.from(cursor.raw() as Iterable<unknown[]>, (row) =>
      row.map((v) => (v instanceof ArrayBuffer ? [...new Uint8Array(v)] : v)),
    );
  } catch (e) {
    throw new Error(workerdSqlMessage(e));
  }
  // As Miniflare counts: rows that triggers and cascades change count too.
  const [total_, lastRowId_] = counters(sql);
  const sizeAfter = sql.databaseSize;
  return {
    columns: cursor.columnNames as string[],
    rows,
    meta: {
      served_by: "workerd",
      served_by_primary: true,
      total_attempts: 1,
      // workerd's clock stands still while JavaScript runs.
      timings: { sql_duration_ms: 0 },
      duration: 0,
      changes: total_ - total,
      last_row_id: lastRowId_,
      changed_db: total_ !== total || lastRowId_ !== lastRowId || sizeAfter !== size,
      size_after: sizeAfter,
      rows_read: cursor.rowsRead,
      rows_written: cursor.rowsWritten,
    },
  };
}

const counters = (sql: Sql): [number, number] =>
  sql.exec("SELECT total_changes(), last_insert_rowid()").raw().next().value;

const objects = (columns: string[], rows: unknown[][]) =>
  rows.map((row) => Object.fromEntries(columns.map((c, i) => [c, row[i]])));

// --- workerd's SQLite refusals and error wording (src/workerd/api/sql.c++, util/sqlite.c++) ---

/** sql.c++'s `SqlStorageRegulator::allowTransactions()`. */
export const TRANSACTION_REFUSED =
  "To execute a transaction, please use the state.storage.transaction() or " +
  "state.storage.transactionSync() APIs instead of the SQL BEGIN TRANSACTION or SAVEPOINT " +
  "statements. The JavaScript API is safer because it will automatically roll back on " +
  "exceptions, and because it interacts correctly with Durable Objects' automatic atomic " +
  "write coalescing.";

const TRANSACTION = /^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;
const UNAUTHORIZED =
  /^\s*(ATTACH|DETACH)\b|^\s*CREATE\s+(TEMP|TEMPORARY)\b|^\s*CREATE\s+(UNIQUE\s+)?INDEX\b[^(]*\btemp\s*\./i;

/** What workerd's authorizer refuses in a D1 statement, before SQLite runs any of it. */
function refuseAsWorkerd(query: string): void {
  for (const s of splitSqlStatements(query)) {
    if (TRANSACTION.test(s)) throw new Error(TRANSACTION_REFUSED);
    if (UNAUTHORIZED.test(s)) throw new Error("not authorized: SQLITE_AUTH");
  }
}

// https://www.sqlite.org/rescode.html#primary_result_code_list (util/sqlite.c++ namedErrorCode)
const PRIMARY = [
  "SQLITE_OK",
  "SQLITE_ERROR",
  "SQLITE_INTERNAL",
  "SQLITE_PERM",
  "SQLITE_ABORT",
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
  "SQLITE_NOMEM",
  "SQLITE_READONLY",
  "SQLITE_INTERRUPT",
  "SQLITE_IOERR",
  "SQLITE_CORRUPT",
  "SQLITE_NOTFOUND",
  "SQLITE_FULL",
  "SQLITE_CANTOPEN",
  "SQLITE_PROTOCOL",
  "SQLITE_EMPTY",
  "SQLITE_SCHEMA",
  "SQLITE_TOOBIG",
  "SQLITE_CONSTRAINT",
  "SQLITE_MISMATCH",
  "SQLITE_MISUSE",
  "SQLITE_NOLFS",
  "SQLITE_AUTH",
  "SQLITE_FORMAT",
  "SQLITE_RANGE",
  "SQLITE_NOTADB",
  "SQLITE_NOTICE",
  "SQLITE_WARNING",
];
// The extended codes a statement's failure gives (util/sqlite.c++ namedExtendedErrorCode).
const EXTENDED: Record<number, string> = {
  275: "SQLITE_CONSTRAINT_CHECK",
  531: "SQLITE_CONSTRAINT_COMMITHOOK",
  3091: "SQLITE_CONSTRAINT_DATATYPE",
  787: "SQLITE_CONSTRAINT_FOREIGNKEY",
  1043: "SQLITE_CONSTRAINT_FUNCTION",
  1299: "SQLITE_CONSTRAINT_NOTNULL",
  2835: "SQLITE_CONSTRAINT_PINNED",
  1555: "SQLITE_CONSTRAINT_PRIMARYKEY",
  2579: "SQLITE_CONSTRAINT_ROWID",
  1811: "SQLITE_CONSTRAINT_TRIGGER",
  2067: "SQLITE_CONSTRAINT_UNIQUE",
  2323: "SQLITE_CONSTRAINT_VTAB",
  257: "SQLITE_ERROR_MISSING_COLLSEQ",
  513: "SQLITE_ERROR_RETRY",
  769: "SQLITE_ERROR_SNAPSHOT",
  516: "SQLITE_ABORT_ROLLBACK",
};
const EXTENDED_BY_NAME = new Map(Object.entries(EXTENDED).map(([code, name]) => [name, +code]));

/** The (extended) result code of a SQLite failure, from node:sqlite's or SQLite WASM's error. */
function resultCode(e: unknown): number | undefined {
  const err = e as { errcode?: unknown; resultCode?: unknown; message?: unknown };
  if (typeof err?.errcode === "number") return err.errcode;
  if (typeof err?.resultCode === "number") return err.resultCode;
  const m = /^(SQLITE_[A-Z_]+): sqlite3 result code (\d+)/.exec(String(err?.message ?? ""));
  if (m) return Number(m[2]);
  const name = /^(SQLITE_[A-Z_]+)\b/.exec(String(err?.message ?? ""))?.[1];
  if (name) return EXTENDED_BY_NAME.get(name) ?? PRIMARY.indexOf(name);
  return undefined;
}

/**
 * A SQLite failure worded as workerd's `dbErrorMessage`: SQLite's message, its primary code's
 * name and, when it says more, the extended code's. CellB's own refusals ("not authorized")
 * read as workerd's authorizer's; messages workerd tailors (and already worded ones) pass.
 */
export function workerdSqlMessage(e: unknown): string {
  const raw = String((e as Error)?.message ?? e);
  if (/: SQLITE_[A-Z_]+( \(extended: SQLITE_[A-Z_]+\))?$/.test(raw)) return raw;
  const refused = /^SQL error: prepare SQL cursor: (.*)$/.exec(raw)?.[1];
  if (refused !== undefined)
    return refused === "not authorized" ? "not authorized: SQLITE_AUTH" : refused;
  const message = raw
    .replace(/^SQLITE_\w+: sqlite3 result code \d+: /, "")
    .replace(/^SQL error: /, "");
  const code = resultCode(e);
  // Not SQLite's own failure (one of CellB's checks): its message.
  if (code === undefined) return message;
  const primary = PRIMARY[code & 0xff] ?? `SQLITE_UNKNOWN_ERROR_CODE(${code & 0xff})`;
  const extended = code !== (code & 0xff) ? EXTENDED[code] : undefined;
  return `${message}: ${primary}${extended ? ` (extended: ${extended})` : ""}`;
}
