import type { CommitChanges, SqlResult, SyncSqlDriver } from "../ports.js";
import { LOG_SEQ_READ, LOG_SEQ_WRITE, LOG_TABLE } from "./celld-schema.js";
import { completeSqlStatements, lacksStatement, splitSqlStatements } from "./sql-split.js";

const FORBIDDEN_TXN = /^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;
const FORBIDDEN_INTERNAL = /\b_cf_\w*/i;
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

/** The SQL text with string literals and comments blanked out (quoted identifiers stay). */
function withoutLiterals(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, " ");
}

/**
 * Why celld's authorizer refuses a statement at prepare time, or undefined: transaction
 * statements and internal tables. Names inside string literals and comments are values, not
 * tables: `WHERE callback = '_cf_x'` is allowed (the Agents SDK writes one).
 */
function refusal(query: string): string | undefined {
  const pragma = pragmaRefusal(query);
  if (pragma) return pragma;
  const code = withoutLiterals(query);
  if (FORBIDDEN_TXN.test(code)) return TRANSACTIONS_REFUSED;
  if (FORBIDDEN_DDL.test(code)) return "not authorized";
  const internal = FORBIDDEN_INTERNAL.exec(code);
  if (!internal) return undefined;
  const table = internal[0];
  // celld names the first column of its own internal schema (_cf_KV starts with `scope`).
  return `access to ${table}.${table.toLowerCase() === "_cf_kv" ? "scope" : "key"} is prohibited`;
}

/** SQLite's own message, without the prefix SQLite WASM adds to it. */
const sqliteMessage = (e: unknown) =>
  String((e as Error)?.message ?? e).replace(/^SQLITE_\w+: sqlite3 result code \d+: /, "");

/**
 * What a cursor reports to its `SqlStorage`: it has started stepping (holds its statement open,
 * as SQLite's would), or it is done with it (read to the end, or closed).
 */
interface CursorOwner {
  opened(cursor: object): WeakRef<object>;
  released(ref: WeakRef<object>): void;
}

/**
 * `ctx.storage.sql.exec()` cursor (iterable, one-shot like the CF one). The rows are read at
 * `exec()`, but a cursor that has started stepping and is neither read to the end nor closed
 * counts as an open statement, as in workerd and celld: a `DROP` fails meanwhile
 * (statewalker/cellb.dev#338). `close()` and `[Symbol.dispose]()` release it.
 */
export class SqlStorageCursor<T = Record<string, unknown>> implements Iterable<T> {
  readonly columnNames: string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
  #rows: unknown[][];
  #pos = 0;
  #owner?: CursorOwner;
  /** Set while the cursor holds its statement open. */
  #open?: WeakRef<object>;
  constructor(r: SqlResult, owner?: CursorOwner) {
    this.columnNames = r.columnNames;
    this.#rows = r.rows;
    this.rowsRead = r.rows.length;
    this.rowsWritten = r.rowsWritten;
    this.#owner = owner;
  }
  /** The next row; reading one opens the statement, reading past the last releases it. */
  #step(): unknown[] | undefined {
    if (this.#pos >= this.#rows.length) {
      this.close();
      return undefined;
    }
    const row = this.#rows[this.#pos++];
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
  /** Releases the statement; the rows not read are dropped. Calling it again does nothing. */
  close(): void {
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
/** Statements that may write (a conservative test: WITH … and PRAGMAs count as writes). */
const WRITES = /^\s*(INSERT|REPLACE|UPDATE|DELETE|CREATE|ALTER|DROP|WITH|PRAGMA)\b/i;
/** Statements that surely write, for the warning of `checkWrite()`. */
const SURE_WRITES = /^\s*(INSERT|REPLACE|UPDATE|DELETE|CREATE|ALTER|DROP)\b/i;
const WRITE_TARGET =
  /^\s*(?:INSERT|REPLACE)(?:\s+OR\s+\w+)?\s+INTO\s+["`[]?([\w$]+)|^\s*UPDATE(?:\s+OR\s+\w+)?\s+["`[]?([\w$]+)|^\s*DELETE\s+FROM\s+["`[]?([\w$]+)/i;

export class SqlStorage {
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
    const refused = refusal(query);
    if (refused === TRANSACTIONS_REFUSED) throw new Error(refused);
    const internal = refused === undefined ? undefined : /^access to (\w+)\./.exec(refused);
    if (internal)
      throw new Error(
        this.#exists(internal[1].toLowerCase())
          ? `${refused}: SQLITE_AUTH`
          : `no such table: ${internal[1]}: SQLITE_ERROR`,
      );
    if (refused) throw new Error(`SQL error: prepare SQL cursor: ${refused}`);
    if (bindings.length && countParameters(query) !== bindings.length)
      throw new Error("Wrong number of parameter bindings for SQL query.");
    // Statement after statement, as workerd and celld prepare them: none at all, or a last one
    // of comments alone, is refused.
    if (lacksStatement(query)) throw new Error("SQL code did not contain a statement.");
    if (SURE_WRITES.test(query)) this.checkWrite();
    if (this.#cursorOpen() && dropsObject(query, (name) => this.#exists(name)))
      throw new Error("SQL error: step SQL cursor: database table is locked");
    // Several statements: all run, the cursor is the last one's (its rows and rowsWritten), as
    // workerd's multi-statement exec() gives it.
    const pieces = bindings.length ? [query] : splitSqlStatements(query);
    for (const piece of pieces.slice(0, -1)) this.internalExec(piece);
    return new SqlStorageCursor<T>(
      this.internalExec(pieces.length > 1 ? pieces[pieces.length - 1] : query, bindings),
      this.#cursors,
    );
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
      if (--this.#holds === 0) afterTurn(() => this.commit());
    };
  }

  /** True while an async transaction() holds auto-commit (no consistent snapshot possible). */
  get held(): boolean {
    return this.#holds > 0;
  }

  /** Commits the implicit transaction now (no-op if none, or if held). */
  commit(): void {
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
    afterTurn(() => this.commit());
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
