import type { CommitChanges, SqlResult, SyncSqlDriver } from "../ports.js";
import { LOG_SEQ_READ, LOG_SEQ_WRITE, LOG_TABLE } from "./celld-schema.js";
import { completeSqlStatements, lacksStatement, splitSqlStatements } from "./sql-split.js";
import { sqliteMessage, workerdSqlError } from "./sqlite-errors.js";

const FORBIDDEN_TXN = /^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;
const FORBIDDEN_INTERNAL = /\b_cf_\w+/i;
/** SQLite's own functions, which workerd's allowlist leaves out (sqlite_version() and its kin). */
const INTERNAL_FUNCTION = /\b(sqlite_\w+)\s*\(/i;
const VIRTUAL_TABLE = /^\s*CREATE\s+VIRTUAL\s+TABLE\b[^;]*?\bUSING\s+"?(\w+)/i;
// workerd's four, and sqlite-vec's vec0, which celld and cellb load (celld's vectordb example).
const VTABLE_MODULES = new Set(["fts5", "fts5vocab", "rtree", "rtree_i32", "vec0"]);
/** Creating or dropping an object with an internal name (any case): celld refuses it outright. */
const FORBIDDEN_DDL = /^\s*(CREATE|DROP)\b[^(]*?\b_cf_/i;

/**
 * Runs `fn` after the current macrotask, as workerd commits an implicit transaction after the
 * current turn of its event loop: the writes of every microtask until then share one commit.
 * `setImmediate` on Node; a MessageChannel message in browsers (no timer clamping).
 */
const afterTurn: (fn: () => void) => void = (() => {
  const g = globalThis as { setImmediate?: (fn: () => void) => unknown };
  if (typeof g.setImmediate === "function") return (fn) => void g.setImmediate!(fn);
  if (typeof MessageChannel === "function") {
    const queue: (() => void)[] = [];
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      for (const f of queue.splice(0)) f();
    };
    return (fn) => {
      if (queue.push(fn) === 1) channel.port2.postMessage(null);
    };
  }
  return (fn) => void setTimeout(fn, 0);
})();

/**
 * workerd's SQLite authorizer for pragmas (util/sqlite.c++, as its sql-test.js checks it;
 * statewalker/cellb.dev#281): the pragmas user SQL may run, and how each may be called. Anything
 * else (`page_count`, `auto_vacuum`, `journal_mode`, …) is refused: it reads or changes how the
 * file is kept, which the runtime owns.
 */
const READ_PRAGMAS = new Set([
  "data_version",
  "quick_check",
  "table_list",
  "table_info",
  "table_xinfo",
  "index_list",
  "index_info",
  "index_xinfo",
  "foreign_key_list",
  "foreign_key_check",
  "optimize",
]);
/** Pragmas that may also be set, to a boolean only. */
const BOOLEAN_PRAGMAS = new Set([
  "foreign_keys",
  "defer_foreign_keys",
  "case_sensitive_like",
  "ignore_check_constraints",
  "legacy_alter_table",
  "recursive_triggers",
  "reverse_unordered_selects",
]);
const BOOLEANS = new Set(["true", "false", "on", "off", "yes", "no", "1", "0"]);
/** Read pragmas that take a table or index name, as `(name)` or `= name`. */
const NAMED_PRAGMAS = new Set([
  "table_info",
  "table_xinfo",
  "index_list",
  "index_info",
  "index_xinfo",
  "foreign_key_list",
  "foreign_key_check",
  "table_list",
  "quick_check",
]);
/**
 * SQLite's pragmas (sqlite.org/pragma.html): a table-valued `pragma_<name>` is refused only for
 * these, so a table or column of the application named `pragma_…` stays its own.
 */
const SQLITE_PRAGMAS = new Set(
  (
    "analysis_limit application_id auto_vacuum automatic_index busy_timeout cache_size cache_spill " +
    "case_sensitive_like cell_size_check checkpoint_fullfsync collation_list compile_options " +
    "count_changes data_store_directory data_version database_list default_cache_size " +
    "defer_foreign_keys empty_result_callbacks encoding foreign_key_check foreign_key_list " +
    "foreign_keys freelist_count full_column_names fullfsync function_list hard_heap_limit " +
    "ignore_check_constraints incremental_vacuum index_info index_list index_xinfo " +
    "integrity_check journal_mode journal_size_limit legacy_alter_table legacy_file_format " +
    "locking_mode max_page_count mmap_size module_list optimize page_count page_size parser_trace " +
    "pragma_list query_only quick_check read_uncommitted recursive_triggers " +
    "reverse_unordered_selects schema_version secure_delete short_column_names shrink_memory " +
    "soft_heap_limit stats synchronous table_info table_list table_xinfo temp_store " +
    "temp_store_directory threads trusted_schema user_version vdbe_addoptrace vdbe_debug " +
    "vdbe_listing vdbe_trace wal_autocheckpoint wal_checkpoint writable_schema"
  ).split(" "),
);
const PRAGMA_REFUSED = "not authorized: SQLITE_AUTH";
/** workerd's SqlStorageRegulator::allowTransactions() (api/sql.c++). */
const TRANSACTIONS_REFUSED =
  "To execute a transaction, please use the state.storage.transaction() or " +
  "state.storage.transactionSync() APIs instead of the SQL BEGIN TRANSACTION or SAVEPOINT " +
  "statements. The JavaScript API is safer because it will automatically roll back on " +
  "exceptions, and because it interacts correctly with Durable Objects' automatic atomic " +
  "write coalescing.";

/** Comments replaced by spaces; string literals and quoted identifiers kept as written. */
function withoutComments(sql: string): string {
  return sql.replace(
    /('(?:[^']|'')*'|"(?:[^"]|"")*"|\[[^\]]*\]|`(?:[^`]|``)*`)|--[^\n]*|\/\*[\s\S]*?\*\//g,
    (m, quoted) => quoted ?? " ".repeat(m.length),
  );
}

/** Statement boundaries: the `;` outside literals, quoted identifiers and comments. */
function statements(sql: string): string[] {
  const blank = sql.replace(
    /'(?:[^']|'')*'|"(?:[^"]|"")*"|\[[^\]]*\]|`(?:[^`]|``)*`|--[^\n]*|\/\*[\s\S]*?\*\//g,
    (m) => " ".repeat(m.length),
  );
  const out: string[] = [];
  let start = 0;
  for (const m of blank.matchAll(/;/g)) {
    out.push(sql.slice(start, m.index));
    start = m.index + 1;
  }
  out.push(sql.slice(start));
  return out;
}

/**
 * Whether `sql` drops a table or index that exists: SQLite refuses that (SQLITE_LOCKED, "database
 * table is locked") while another statement of the connection is still stepping.
 */
function dropsObject(sql: string, exists: (name: string) => boolean): boolean {
  for (const statement of statements(withoutComments(sql))) {
    const head = /^\s*DROP\s+(?:TABLE|INDEX)\s+(?:IF\s+EXISTS\s+)?/i.exec(statement);
    if (!head) continue;
    let id = leadingIdentifier(statement.slice(head[0].length));
    if (id && /^\s*\./.test(id.rest)) id = leadingIdentifier(id.rest.replace(/^\s*\./, ""));
    if (id && exists(id.name)) return true;
  }
  return false;
}

/** An identifier at the start of `text`, bare or quoted ("x", [x], `x`), lowercased. */
function leadingIdentifier(text: string): { name: string; rest: string } | undefined {
  const m = /^\s*(?:"((?:[^"]|"")*)"|\[([^\]]*)\]|`((?:[^`]|``)*)`|(\w+))/.exec(text);
  if (!m) return undefined;
  const name = (
    m[1]?.replace(/""/g, '"') ??
    m[2] ??
    m[3]?.replace(/``/g, "`") ??
    m[4] ??
    ""
  ).toLowerCase();
  return { name, rest: text.slice(m[0].length) };
}

/** A pragma statement's parts, `"invalid"` when its head cannot be read, or undefined. */
function pragmaOf(
  statement: string,
): { schema?: string; name: string; arg?: string } | "invalid" | undefined {
  const head = /^\s*(?:EXPLAIN\s+(?:QUERY\s+PLAN\s+)?)?PRAGMA\b/i.exec(statement);
  if (!head) return undefined;
  let id = leadingIdentifier(statement.slice(head[0].length));
  if (!id) return "invalid";
  let schema: string | undefined;
  if (/^\s*\./.test(id.rest)) {
    schema = id.name;
    id = leadingIdentifier(id.rest.replace(/^\s*\./, ""));
    if (!id) return "invalid";
  }
  const rest = id.rest.trim();
  if (!rest) return { schema, name: id.name };
  if (rest.startsWith("=")) return { schema, name: id.name, arg: rest.slice(1).trim() };
  const call = /^\(([\s\S]*)\)$/.exec(rest);
  return call ? { schema, name: id.name, arg: call[1].trim() } : "invalid";
}

/** Why workerd's authorizer refuses a pragma in `sql`, or undefined. */
function pragmaRefusal(sql: string): string | undefined {
  const code = withoutComments(sql);
  // Table-valued pragma functions of SQLite's own pragmas, however quoted: read only, the same names.
  for (const m of code.matchAll(/(?:^|[^\w$])["[`]?pragma_(\w+)/gi)) {
    const name = m[1].toLowerCase();
    if (SQLITE_PRAGMAS.has(name) && !READ_PRAGMAS.has(name) && !BOOLEAN_PRAGMAS.has(name))
      return PRAGMA_REFUSED;
  }
  for (const statement of statements(code)) {
    const p = pragmaOf(statement);
    if (p === undefined) continue;
    if (p === "invalid") return PRAGMA_REFUSED;
    if (p.schema !== undefined && p.schema !== "main") return PRAGMA_REFUSED;
    const { name, arg } = p;
    if (BOOLEAN_PRAGMAS.has(name)) {
      if (arg === undefined) continue;
      // An unterminated quote: SQLite's own error ("unrecognized token") comes first.
      if (/^['"]/.test(arg) && !/^(['"])[\s\S]*\1$/.test(arg)) continue;
      const bare = arg
        .replace(/^(['"])([\s\S]*)\1$/, "$2")
        .trim()
        .toLowerCase();
      if (!BOOLEANS.has(bare)) return PRAGMA_REFUSED;
      continue;
    }
    if (!READ_PRAGMAS.has(name)) return PRAGMA_REFUSED;
    if (arg === undefined) continue;
    if (name === "optimize") {
      if (!/^[-+]?(?:0x[0-9a-f]+|\d+)$/i.test(arg)) return PRAGMA_REFUSED;
      continue;
    }
    // data_version takes nothing; the others a name (or quick_check a count).
    if (!NAMED_PRAGMAS.has(name)) return PRAGMA_REFUSED;
    // An argument that names an internal table is refused as the table is.
    if (/_cf_/i.test(arg)) return PRAGMA_REFUSED;
  }
  return undefined;
}

/** `PRAGMA data_version` (read, as one statement). */
function isDataVersionRead(query: string): boolean {
  const p = pragmaOf(withoutComments(query).replace(/;\s*$/, ""));
  return typeof p === "object" && p.name.toLowerCase() === "data_version" && p.arg === undefined;
}

/**
 * `PRAGMA data_version` as workerd serve's database reads it: one more than this connection's
 * (workerd's own test expects 2 in a database written only through `ctx.storage`). It changes
 * only when another connection commits, which no other connection here does.
 */
function dataVersionAsWorkerd(r: SqlResult): SqlResult {
  return { ...r, rows: r.rows.map((row) => row.map((v) => (typeof v === "number" ? v + 1 : v))) };
}

/**
 * The SQL text with string literals and comments blanked out (quoted identifiers stay). A
 * double-quoted name compared with something (`tbl_name != "_cf_KV"`, `LIKE "_cf_%"`) names no
 * column, so SQLite reads it as a string, and so does this.
 */
function withoutLiterals(sql: string): string {
  return sql
    .replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, " ")
    .replace(/(=|<>|<|>|\b(?:LIKE|GLOB|MATCH|REGEXP))(\s*)"(?:[^"]|"")*"/gi, "$1$2 ");
}

/**
 * Why celld's authorizer refuses a statement at prepare time, or undefined: transaction
 * statements and internal tables. Names inside string literals and comments are values, not
 * tables: `WHERE callback = '_cf_x'` is allowed (the Agents SDK writes one).
 */
function refusal(query: string, kvColumn = "scope"): string | undefined {
  const pragma = pragmaRefusal(query);
  if (pragma) return pragma;
  const code = withoutLiterals(query);
  if (FORBIDDEN_TXN.test(code)) return TRANSACTIONS_REFUSED;
  if (FORBIDDEN_DDL.test(code)) return "not authorized";
  // workerd's authorizer: no sqlite_*() function, virtual tables of known modules only.
  const fn = INTERNAL_FUNCTION.exec(code);
  if (fn) return `not authorized to use function: ${fn[1]}`;
  const vtable = VIRTUAL_TABLE.exec(code);
  if (vtable && !VTABLE_MODULES.has(vtable[1].toLowerCase())) return "not authorized";
  const internal = FORBIDDEN_INTERNAL.exec(code);
  if (!internal) return undefined;
  const table = internal[0];
  // SQLite's authorizer names the first column read: _cf_KV starts with `scope` in celld's
  // schema, with `key` in workerd's.
  return `access to ${table}.${table.toLowerCase() === "_cf_kv" ? kvColumn : "key"} is prohibited`;
}

/**
 * What a cursor reports to its `SqlStorage`: it has started stepping (holds its statement open,
 * as SQLite's would), or it is done with it (read to the end, or closed).
 */
interface CursorOwner {
  opened(cursor: object): WeakRef<object>;
  released(ref: WeakRef<object>): void;
  /** Throws when called from another Durable Object than the cursor's. */
  check(): void;
}

/** workerd's IoContext::throwNotCurrentJsError(), for a cursor's state (an IoOwn). */
const DIFFERENT_OBJECT =
  "Cannot perform I/O on behalf of a different Durable Object. I/O objects (such as streams, request/response bodies, and others) created in the context of one Durable Object cannot be accessed from a different Durable Object in the same isolate. This is a limitation of Cloudflare Workers which allows us to improve overall performance. (I/O type: workerd::api::SqlStorage::Cursor::State)";

/**
 * `ctx.storage.sql.exec()` cursor (iterable, one-shot like the CF one). The rows are read at
 * `exec()`, but a cursor that has started stepping and is neither read to the end nor closed
 * counts as an open statement, as in workerd and celld: a `DROP` fails meanwhile
 * (statewalker/cellb.dev#338). `close()` and `[Symbol.dispose]()` release it.
 */
export class SqlStorageCursor<T = Record<string, unknown>> implements Iterable<T> {
  readonly columnNames: string[];
  readonly rowsWritten: number;
  #rows: unknown[][];
  #pos = 0;
  /** The rows read when the cursor was closed (its rows are dropped then). */
  #readAtClose: number | undefined;
  #owner?: CursorOwner;
  /** Set while the cursor holds its statement open. */
  #open?: WeakRef<object>;
  /** The error of the row after the last one (a SELECT that fails part way, as workerd's). */
  #failure: { error: unknown } | undefined;
  constructor(r: SqlResult, owner?: CursorOwner, failure?: { error: unknown }) {
    this.#failure = failure;
    this.columnNames = r.columnNames;
    this.#rows = r.rows;
    this.rowsWritten = r.rowsWritten;
    this.#owner = owner;
  }
  /**
   * Rows read so far, as workerd counts them: its query steps to the first row at exec() and
   * one row ahead of each one returned, so the count runs one ahead of the rows taken.
   */
  get rowsRead(): number {
    return this.#readAtClose ?? Math.min(this.#rows.length, this.#pos + 1);
  }
  /** The next row; reading one opens the statement, reading past the last releases it. */
  #step(): unknown[] | undefined {
    if (this.holdsStatement) this.#owner?.check();
    if (this.#pos >= this.#rows.length) {
      this.close();
      return undefined;
    }
    const row = this.#rows[this.#pos++];
    if (this.#pos >= this.#rows.length && this.#failure) {
      // workerd steps one row ahead of the row it returns: the failing row's error comes with
      // the last good one, which is lost. The statement stays held until close().
      const { error } = this.#failure;
      this.#failure = undefined;
      if (!this.#open && this.#owner) this.#open = this.#owner.opened(this);
      this.#readAtClose = this.#pos;
      this.#rows = [];
      this.#pos = 0;
      throw error;
    }
    if (this.#pos >= this.#rows.length) this.close();
    else if (!this.#open && this.#owner) this.#open = this.#owner.opened(this);
    return row;
  }
  next(): IteratorResult<T> {
    // As workerd: the final result has no `value` key ({ done: true }).
    const row = this.#step();
    if (!row) return { done: true } as IteratorReturnResult<undefined>;
    return { done: false, value: this.#obj(row) };
  }
  [Symbol.iterator](): Iterator<T> {
    return this;
  }
  toArray(): T[] {
    return [...this];
  }
  one(): T {
    const rest = this.toArray();
    if (rest.length !== 1)
      throw new Error(
        `Expected exactly one result from SQL query, but got ${rest.length === 0 ? "no" : "multiple"} results.`,
      );
    return rest[0];
  }
  *raw(): IterableIterator<unknown[]> {
    for (let row = this.#step(); row; row = this.#step()) yield row;
  }
  /** Whether exec() reused the query's cached statement (workerd's test-only property). */
  reusedCachedQueryForTest = false;
  /** The cursor still holds its statement: neither read to the end nor closed. */
  get holdsStatement(): boolean {
    return this.#readAtClose === undefined;
  }
  /** Releases the statement; the rows not read are dropped. Calling it again does nothing. */
  close(): void {
    if (this.holdsStatement) this.#owner?.check();
    this.#readAtClose ??= this.rowsRead;
    this.#rows = []; // as workerd: a closed cursor reads as done
    this.#pos = 0;
    if (!this.#open) return;
    this.#owner?.released(this.#open);
    this.#open = undefined;
  }
  [Symbol.dispose](): void {
    this.close();
  }
  #obj(row: unknown[]): T {
    const o: Record<string, unknown> = {};
    for (const [i, c] of this.columnNames.entries()) o[c] = row[i];
    return o as T;
  }
}

/**
 * `ctx.storage.sql` with SQLite-backed-DO semantics: every write opens an
 * IMPLICIT transaction that commits on the next microtask (i.e. when the
 * handler yields). Sync writes therefore coalesce atomically, and the
 * output gate only has to await durability of the commit.
 */
const DDL = /^\s*(CREATE|ALTER|DROP)\b/i;
/** Errors after which SQLite may roll the whole transaction back by itself. */
const ROLLS_BACK =
  /SQLITE_(IOERR|FULL|NOMEM|BUSY|INTERRUPT|CORRUPT)|disk I\/O error|database or disk is full|out of memory|interrupted/i;
/** Statements that may write (a conservative test, past leading comments: WITH … and PRAGMAs count as writes). */
const WRITES =
  /^(?:\s|--[^\n]*(?:\n|$)|\/\*(?:[^*]|\*(?!\/))*\*\/)*(INSERT|REPLACE|UPDATE|DELETE|CREATE|ALTER|DROP|WITH|PRAGMA)\b/i;
/** Statements that surely write, for the warning of `checkWrite()`. */
const SURE_WRITES = /^\s*(INSERT|REPLACE|UPDATE|DELETE|CREATE|ALTER|DROP)\b/i;
const WRITE_TARGET =
  /^\s*(?:INSERT|REPLACE)(?:\s+OR\s+\w+)?\s+INTO\s+["`[]?([\w$]+)|^\s*UPDATE(?:\s+OR\s+\w+)?\s+["`[]?([\w$]+)|^\s*DELETE\s+FROM\s+["`[]?([\w$]+)/i;

/**
 * Runs `fn` with `sql`'s shadow tables writable (SQLite's defensive mode off), for CellB's own
 * copies of a database (D1's move into workerd's object). Worker code keeps defensive mode, as on
 * workerd: it is no method of `ctx.storage.sql`.
 */
export function withShadowTablesWritable<T>(sql: SqlStorage, fn: () => T): T {
  const driver = driverOf(sql);
  return driver.unguarded ? driver.unguarded(fn) : fn();
}
let driverOf: (sql: SqlStorage) => SyncSqlDriver;

export class SqlStorage {
  static {
    driverOf = (sql) => sql.#driver;
  }
  #driver: SyncSqlDriver;
  #onCommit: (changes?: CommitChanges) => void;
  #inTxn = false;
  /** The implicit transaction has written (its loss must fail the commit, not pass silently). */
  #wrote = false;
  /** Why SQLite rolled the implicit transaction back by itself (after an I/O error), if it did. */
  #lost: unknown;
  #holds = 0;
  #depth = 0;
  /**
   * Set by `ctx.storage`: true when called from another event while an async `transaction()` is
   * open, where async context tells them apart.
   */
  outsideTransaction?: () => boolean;
  /**
   * Set by `ctx.storage`: true when called from an event of another Durable Object, where async
   * context tells (a cursor is then refused, as workerd's).
   */
  foreignObject?: () => boolean;
  /** The first column of `_cf_KV` in the object's storage format (`ctx.storage` sets it). */
  kvColumn = "scope";
  #warnedOutside = false;
  // Transaction-log capture (only when the durability port asks for it).
  readonly #capture: boolean;
  #ddl: string[] = [];
  #statements: [string, unknown[]][] = [];
  readonly #noPk = new Map<string, boolean>();
  #changesAtBegin = 0;
  #schemaAtBegin = 0;
  #schemaVersion(): number {
    return Number(this.#driver.exec("PRAGMA schema_version", []).rows[0]?.[0] ?? 0);
  }
  #totalChanges(): number {
    return Number(this.#driver.exec("SELECT total_changes()", []).rows[0]?.[0] ?? 0);
  }

  constructor(
    driver: SyncSqlDriver,
    onCommit: (changes?: CommitChanges) => void,
    opts: { capture?: boolean } = {},
  ) {
    this.#driver = driver;
    this.#onCommit = onCommit;
    this.#capture = !!opts.capture;
    if (this.#capture && !driver.captureStart)
      throw new Error("This SyncSqlDriver cannot capture changes: no transaction-log durability");
  }

  /** Records what the changeset cannot carry: schema changes, and writes to PK-less tables. */
  #record(query: string, bindings: unknown[]): void {
    if (!this.#capture) return;
    if (DDL.test(query)) {
      this.#ddl.push(query);
      this.#noPk.clear();
      return;
    }
    if (this.#driver.captureCoversRowidTables !== false) return;
    const m = WRITE_TARGET.exec(query);
    const table = m?.[1] ?? m?.[2] ?? m?.[3];
    if (table && this.#tableHasNoPk(table)) this.#statements.push([query, bindings]);
  }

  #tableHasNoPk(table: string): boolean {
    let v = this.#noPk.get(table);
    if (v === undefined) {
      const info = this.#driver.exec(`SELECT count(*) FROM pragma_table_info(?) WHERE pk > 0`, [
        table,
      ]);
      v = Number(info.rows[0]?.[0] ?? 0) === 0;
      this.#noPk.set(table, v);
    }
    return v;
  }

  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlStorageCursor<T> {
    // Messages as workerd words them (storage-details project): its own for a transaction
    // statement, SQLite's (with the error code) for an internal table.
    const refused = refusal(query, this.kvColumn);
    if (refused === TRANSACTIONS_REFUSED) throw new Error(refused);
    const internal = refused === undefined ? undefined : /^access to (\w+)\./.exec(refused);
    if (internal)
      throw new Error(
        this.#exists(internal[1].toLowerCase())
          ? `${refused}: SQLITE_AUTH`
          : `no such table: ${internal[1]}: SQLITE_ERROR`,
      );
    if (refused?.startsWith("not authorized")) throw new Error(`${refused}: SQLITE_AUTH`);
    if (refused) throw new Error(`SQL error: prepare SQL cursor: ${refused}`);
    if (countParameters(query) !== bindings.length)
      throw new Error("Wrong number of parameter bindings for SQL query.");
    // Statement after statement, as workerd and celld prepare them: none at all, or a last one
    // of comments alone, is refused.
    if (lacksStatement(query)) throw new Error("SQL code did not contain a statement.");
    if (SURE_WRITES.test(query)) this.checkWrite();
    if (this.#cursorOpen() && dropsObject(query, (name) => this.#exists(name)))
      // As workerd (util/sqlite.c++ dbErrorMessage()), statewalker/cellb.dev#338.
      throw new Error("database table is locked: SQLITE_LOCKED");
    let result: SqlResult;
    let failure: { error: unknown } | undefined;
    // Several statements: all run, the cursor is the last one's (its rows and rowsWritten), as
    // workerd's multi-statement exec() gives it.
    const pieces = bindings.length ? [query] : splitSqlStatements(query);
    try {
      for (const piece of pieces.slice(0, -1)) this.internalExec(piece);
      result = this.internalExec(pieces.length > 1 ? pieces[pieces.length - 1] : query, bindings);
    } catch (raw) {
      const e = workerdSqlError(raw, query);
      const before = this.#rowsBeforeFailure(query, bindings, raw);
      if (!before) throw e;
      result = before;
      failure = { error: e };
    }
    if (isDataVersionRead(query)) result = dataVersionAsWorkerd(result);
    const cursor = new SqlStorageCursor<T>(result, this.#cursors, failure);
    cursor.reusedCachedQueryForTest = this.#cache(query, cursor);
    return cursor;
  }

  /**
   * The rows a SELECT gives before the row whose evaluation fails (`json('not json')` in its
   * third row): workerd steps its statement row by row, so such a query fails only at the
   * `next()` that steps into that row, after giving the rows before it. This driver runs a
   * statement whole, so they are found again with `LIMIT` over the query, for SELECTs only (no
   * side effects). None when the first row fails (exec() throws then, as workerd's) or when the
   * failure is not one of a row (the query fails to prepare, or fails another way under `LIMIT`).
   */
  #rowsBeforeFailure(query: string, bindings: unknown[], e: unknown): SqlResult | undefined {
    const body = query.trim().replace(/;\s*$/, "");
    if (!/^SELECT\b/i.test(body) || body.includes(";")) return undefined;
    if (ROLLS_BACK.test(String((e as Error)?.message ?? e)) || !this.#inTxnIntact())
      return undefined;
    const wrapped = `SELECT * FROM (${body}\n) LIMIT ?`;
    const run = (n: number): SqlResult | undefined => {
      try {
        return this.#driver.exec(wrapped, [...bindings, n]);
      } catch {
        return undefined;
      }
    };
    const none = run(0);
    if (!none) return undefined; // not a failure of a row
    let good = none;
    let ok = 0;
    let bad = 1;
    for (let r = run(bad); r; r = run(bad)) {
      if (r.rows.length < bad) return undefined; // every row reads under LIMIT
      [good, ok, bad] = [r, bad, bad * 2];
    }
    while (bad - ok > 1) {
      const mid = (ok + bad) >> 1;
      const r = run(mid);
      if (r) [good, ok] = [r, mid];
      else bad = mid;
    }
    return ok === 0 ? undefined : { ...good, columnNames: none.columnNames };
  }

  /** The implicit transaction survived the failed statement (SQLite did not roll it back). */
  #inTxnIntact(): boolean {
    return !this.#inTxn || this.#driver.inTransaction?.() !== false;
  }

  /**
   * workerd's statement cache (api/sql.c++), as far as it shows: a query's second exec() reuses
   * its statement (`reusedCachedQueryForTest`) unless a cursor of it still holds it (not read to
   * the end, not closed), when it runs as a one-off. Bounded as workerd's (1 MiB of queries).
   */
  readonly #statementCache = new Map<string, { holder?: WeakRef<SqlStorageCursor<unknown>> }>();
  #statementBytes = 0;
  #cache(query: string, cursor: SqlStorageCursor<unknown>): boolean {
    const slot = this.#statementCache.get(query);
    if (slot) {
      this.#statementCache.delete(query); // the most recently used goes last
      this.#statementCache.set(query, slot);
      if (slot.holder?.deref()?.holdsStatement) return false;
      slot.holder = new WeakRef(cursor);
      return true;
    }
    this.#statementCache.set(query, { holder: new WeakRef(cursor) });
    this.#statementBytes += query.length;
    for (const [q] of this.#statementCache) {
      if (this.#statementBytes <= 1024 * 1024) break;
      this.#statementCache.delete(q);
      this.#statementBytes -= q.length;
    }
    return false;
  }

  /**
   * Cursors that have started stepping and are not done (`SqlStorageCursor`), held weakly: a
   * cursor dropped unfinished releases its statement once collected, as workerd's destructor does.
   */
  readonly #openCursors = new Set<WeakRef<object>>();
  readonly #cursors: CursorOwner = {
    opened: (c) => {
      const ref = new WeakRef(c);
      this.#openCursors.add(ref);
      return ref;
    },
    released: (ref) => void this.#openCursors.delete(ref),
    check: () => {
      if (this.foreignObject?.()) throw new Error(DIFFERENT_OBJECT);
    },
  };

  /** A cursor still holds its statement open (collected ones are pruned). */
  #cursorOpen(): boolean {
    for (const ref of this.#openCursors) if (!ref.deref()) this.#openCursors.delete(ref);
    return this.#openCursors.size > 0;
  }

  /** A table or index of that name exists (the name lowercased, as `dropsObject` gives it). */
  #exists(name: string): boolean {
    return (
      this.#driver.exec(
        "SELECT 1 FROM sqlite_master WHERE lower(name) = ? AND type IN ('table', 'index')",
        [name],
      ).rows.length > 0
    );
  }

  /**
   * workerd's `sql.prepare(query)`: a reusable statement, called with bindings.
   * Not in Cloudflare's public docs, but used by Miniflare's simulator objects.
   */
  prepare<T = Record<string, unknown>>(
    query: string,
  ): (...bindings: unknown[]) => SqlStorageCursor<T> {
    return (...bindings) => this.exec<T>(query, ...bindings);
  }

  /**
   * workerd's experimental `sql.ingest(text)`, for SQL that arrives in pieces: runs the complete
   * statements at the start of `text` and returns the rest, to be prefixed to the next piece.
   * As celld: errors read `prepare ingested SQL: …` (refused, or not valid SQL) or `step ingested
   * SQL: …` (failed while running); statements before a failing one stay applied; `rowsWritten`
   * includes trigger writes; there is no `rowsRead`.
   */
  ingest(text: string): { remainder: string; statementCount: number; rowsWritten: number } {
    const { statements, remainder } = completeSqlStatements(String(text));
    const before = this.#totalChanges();
    for (const statement of statements) {
      const refused = refusal(statement);
      // celld's words here (sql-ingest, which cellb answers as celld does).
      if (refused)
        throw new Error(
          `SQL error: prepare ingested SQL: ${refused === TRANSACTIONS_REFUSED ? "not authorized" : refused}`,
        );
      try {
        this.#driver.exec(`EXPLAIN ${statement}`, []); // prepares it without running it
      } catch (e) {
        throw new Error(`SQL error: prepare ingested SQL: ${sqliteMessage(e)}`);
      }
      try {
        this.internalExec(statement);
      } catch (e) {
        throw new Error(`SQL error: step ingested SQL: ${sqliteMessage(e)}`);
      }
    }
    return {
      remainder,
      statementCount: statements.length,
      rowsWritten: this.#totalChanges() - before,
    };
  }

  /**
   * A synchronous write made from another event while an async `transaction()` is open lands in
   * that transaction's savepoint, and is undone if it rolls back. On workerd that event would not
   * run until the transaction ends; a synchronous call cannot wait, so this warns, once per
   * object. (Async storage calls wait for the transaction instead.)
   */
  checkWrite(): void {
    if (this.#warnedOutside || !this.outsideTransaction?.()) return;
    this.#warnedOutside = true;
    console.warn(
      "cellb: a synchronous storage write from another event while storage.transaction() is open; it is undone if that transaction rolls back (on workerd the event would wait for it)",
    );
  }

  get databaseSize(): number {
    return this.#driver.databaseSize();
  }

  /** Unguarded path for the runtime's own tables (_cf_KV, _cf_METADATA). */
  internalExec(query: string, bindings: unknown[] = []): SqlResult {
    this.#ensureTxn();
    let r: SqlResult;
    try {
      r = this.#driver.exec(query, bindings);
    } catch (e) {
      this.#afterFailure(e);
      throw e;
    }
    if (!this.#wrote && WRITES.test(query)) this.#wrote = true;
    this.#record(query, bindings);
    return r;
  }

  /**
   * After a failed statement: SQLite rolls the whole transaction back by itself on some errors
   * (I/O, disk full, out of memory). A read-only transaction lost nothing: the statement's error
   * fails the request, and the next one starts afresh. One that had written lost those writes:
   * its commit fails with the cause (the object resets, as workerd's does).
   */
  #afterFailure(e: unknown): void {
    if (!this.#inTxn) return;
    const open = this.#driver.inTransaction?.();
    if (open === true) return; // only the statement failed
    if (open === undefined) {
      // No way to ask the driver: only errors after which SQLite rolls back are checked, with a
      // statement (one that fails, and is logged by some builds, while the transaction is open).
      if (!ROLLS_BACK.test(String((e as Error)?.message ?? e))) return;
      try {
        this.#driver.exec("BEGIN", []); // succeeds only outside a transaction
      } catch {
        return;
      }
      this.#driver.exec("ROLLBACK", []); // the probe's own transaction
    }
    const wrote = this.#wrote;
    this.#inTxn = false;
    this.#wrote = false;
    this.#driver.discardDirtyPages?.();
    for (const f of this.rolledBack) f();
    if (this.#capture) {
      this.#driver.captureDiscard?.();
      this.#ddl = [];
      this.#statements = [];
    }
    if (wrote) this.#lost = e;
  }

  /** True inside a `transactionSync()` closure. */
  get inTransactionSync(): boolean {
    return this.#depth > 0;
  }

  transactionSync<T>(fn: () => T): T {
    this.#ensureTxn();
    const sp = `_cf_sp${++this.#depth}`;
    this.#driver.exec(`SAVEPOINT ${sp}`, []);
    const marks = [this.#ddl.length, this.#statements.length] as const;
    try {
      const r = fn();
      this.#driver.exec(`RELEASE ${sp}`, []);
      return r;
    } catch (e) {
      // SQLite rolled the whole transaction back by itself (#afterFailure): no savepoint left.
      if (!this.#inTxn) throw e;
      this.#driver.exec(`ROLLBACK TO ${sp}`, []);
      for (const f of this.rolledBack) f();
      this.#ddl.length = marks[0];
      this.#statements.length = marks[1];
      this.#driver.exec(`RELEASE ${sp}`, []);
      throw e;
    } finally {
      this.#depth--;
    }
  }

  /** Suspends auto-commit (used by the async `transaction()` which spans awaits). */
  hold(): () => void {
    this.#holds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.#holds === 0) afterTurn(() => this.#commitLater());
    };
  }

  /** True while an async transaction() holds auto-commit (no consistent snapshot possible). */
  get held(): boolean {
    return this.#holds > 0;
  }

  /** Set once the database closed: why, and whether the last turn's writes went with it. */
  #abandoned: { cause: Error; dropped: boolean } | undefined;

  /**
   * The database closes. What the last turn wrote and did not commit is dropped, and an event that
   * waits for it fails with `cause`.
   */
  abandon(cause: Error): void {
    this.#abandoned ??= { cause, dropped: this.#wrote || this.#lost !== undefined };
    this.#inTxn = false;
    this.#wrote = false;
    this.#lost = undefined;
  }

  /** The commit after a turn: none once the database closed (nothing could catch its error). */
  #commitLater(): void {
    if (!this.#abandoned) this.commit();
  }

  /** Commits the implicit transaction now (no-op if none, or if held). */
  commit(): void {
    if (this.#abandoned?.dropped) throw this.#abandoned.cause;
    if (this.#lost !== undefined && this.#holds === 0) {
      const cause = this.#lost;
      this.#lost = undefined;
      throw new Error(`the transaction's writes were rolled back after: ${sqliteMessage(cause)}`, {
        cause,
      });
    }
    if (!this.#inTxn || this.#holds > 0) return;
    let changes: CommitChanges | undefined;
    // Read-only transactions produce no log segment ("IF NOT EXISTS" DDL that changed
    // nothing included: the schema version tells).
    if (this.#capture && this.#ddl.length && this.#schemaVersion() === this.#schemaAtBegin)
      this.#ddl = [];
    if (this.#capture && (this.#ddl.length || this.#totalChanges() !== this.#changesAtBegin)) {
      // The log sequence number lives in the database, inside the same transaction.
      this.#driver.exec(LOG_TABLE, []);
      const row = this.#driver.exec(LOG_SEQ_READ, []).rows[0];
      const logSeq = Number(row?.[0] ?? 0) + 1;
      this.#driver.exec(LOG_SEQ_WRITE, [logSeq]);
      changes = {
        logSeq,
        ddl: this.#ddl,
        changeset: new Uint8Array(),
        statements: this.#statements,
      };
    }
    this.#inTxn = false;
    this.#wrote = false;
    this.#driver.exec("COMMIT", []);
    if (this.#capture) {
      const changeset = this.#driver.captureTake!();
      if (changes) changes.changeset = changeset;
      this.#ddl = [];
      this.#statements = [];
    }
    this.#onCommit(changes);
  }

  /** Called after a rollback (lazily created internal tables may be gone). */
  readonly rolledBack = new Set<() => void>();

  rollback(): void {
    this.#lost = undefined;
    if (!this.#inTxn) return;
    this.#inTxn = false;
    this.#wrote = false;
    this.#driver.exec("ROLLBACK", []);
    this.#driver.discardDirtyPages?.(); // pages a rolled-back transaction spilled are not a commit
    for (const f of this.rolledBack) f();
    if (this.#capture) {
      this.#driver.captureDiscard?.();
      this.#ddl = [];
      this.#statements = [];
    }
  }

  #ensureTxn(): void {
    if (this.#inTxn) return;
    this.#driver.exec("BEGIN", []);
    if (this.#capture) {
      this.#driver.captureStart!();
      this.#changesAtBegin = this.#totalChanges();
      this.#schemaAtBegin = this.#schemaVersion();
    }
    this.#inTxn = true;
    afterTurn(() => this.#commitLater());
  }
}

/** Parameters a statement expects: anonymous `?` count, highest `?NNN`, distinct named ones. */
export function countParameters(sql: string): number {
  let anon = 0;
  let maxNumbered = 0;
  const named = new Set<string>();
  const re = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|\?(\d*)|([:@$][A-Za-z_]\w*)/g;
  for (let m = re.exec(sql); m; m = re.exec(sql)) {
    if (m[1] !== undefined) {
      if (m[1] === "") anon++;
      else maxNumbered = Math.max(maxNumbered, Number(m[1]));
    } else if (m[2]) named.add(m[2]);
  }
  const positional = maxNumbered ? Math.max(maxNumbered, anon) : anon;
  return positional + named.size;
}
