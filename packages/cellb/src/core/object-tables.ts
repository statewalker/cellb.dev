import { CELLD_SCHEMA } from "./celld-schema.js";

/**
 * Where an object keeps its own state inside its database, as one runtime or the other lays it
 * out, so that the database (and the log of its pages) reads the same in that runtime:
 *
 * - `celld`: celld's tables (celld-schema.ts), rows keyed by the cell's scope `<Class>:<id>`.
 * - `workerd`: workerd's (`util/sqlite-kv.c++`, `util/sqlite-metadata.c++`): KV in
 *   `_cf_KV(key, value) WITHOUT ROWID`, the alarm in `_cf_METADATA` key 1 as nanoseconds since
 *   the epoch. workerd keeps an alarm's retry count in memory, and so does this dialect.
 */
export type StorageFormat = "celld" | "workerd";

/**
 * The format of a runtime that names none and whose storage names none:
 * `CELLB_STORAGE_FORMAT=workerd` in the environment (Node), else celld's. It lets one test
 * suite run on both formats.
 */
export function defaultStorageFormat(): StorageFormat {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  return env?.CELLB_STORAGE_FORMAT === "workerd" ? "workerd" : "celld";
}

/** A statement runner: the storage's internal one (no `_cf_` check). */
export type Exec = (
  sql: string,
  params?: unknown[],
) => {
  rows: unknown[][];
  rowsWritten: number;
};

/** The stored alarm, with what the alarm loop needs to tell a handler's own change apart. */
export interface AlarmRow {
  at: number;
  retry: number;
  counted: number;
  generation: string;
}

export interface KvRange {
  start?: string;
  startAfter?: string;
  end?: string;
  prefix?: string;
  reverse?: boolean;
  limit?: number;
}

/** One object's internal tables. All writes run inside the caller's transaction. */
export interface ObjectTables {
  readonly format: StorageFormat;
  /** Creates the tables (idempotent); records `actorName` when given. */
  init(exec: Exec, actorName?: string): void;
  kvGet(exec: Exec, key: string): Uint8Array | undefined;
  kvPut(exec: Exec, key: string, value: Uint8Array): void;
  kvDelete(exec: Exec, key: string): boolean;
  kvList(exec: Exec, range: KvRange): Iterable<[string, Uint8Array]>;
  kvDeleteAll(exec: Exec): void;
  alarm(exec: Exec): AlarmRow | null;
  setAlarm(exec: Exec, at: number): void;
  /** Deletes the alarm (only if it is still due at `at`, when given). */
  deleteAlarm(exec: Exec, at?: number): void;
  /** A failed handler's retry: due at `at`, one more counted failure. */
  retryAlarm(exec: Exec, at: number): void;
  /** The alarm's due time, read-only and without creating tables (a cell restored on open). */
  storedAlarm(exec: Exec): number | null;
  /** The name the object was addressed by, read-only, if it was recorded. */
  storedName(exec: Exec): string | undefined;
  /** Moves rows written under another scope to this one (celld's facet databases). */
  rescope(exec: Exec): void;
  /** The next local bookmark number (`getCurrentBookmark()`); each call advances it. */
  nextBookmark(exec: Exec): bigint;
}

/**
 * An object's tables in a storage format. In workerd's they are exactly as workerd writes them:
 * the name an object was addressed by goes with its alarm, in the alarm index (core/alarms.ts).
 */
export function objectTables(format: StorageFormat, scope: string): ObjectTables {
  return format === "workerd" ? new WorkerdTables() : new CelldTables(scope);
}

const bytes = (v: unknown) => new Uint8Array(v as ArrayBuffer);
const tryRead = <T>(fn: () => T): T | undefined => {
  try {
    return fn();
  } catch {
    return undefined; // the table does not exist yet
  }
};

function rangeSql(key: string, range: KvRange, where: string[], params: unknown[]): string {
  const add = (clause: string, ...values: unknown[]) => {
    where.push(clause);
    params.push(...values);
  };
  if (range.start !== undefined) add(`${key} >= ?`, range.start);
  if (range.startAfter !== undefined) add(`${key} > ?`, range.startAfter);
  if (range.end !== undefined) add(`${key} < ?`, range.end);
  if (range.prefix !== undefined)
    add(`substr(${key}, 1, ?) = ?`, range.prefix.length, range.prefix);
  let q = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  q += ` ORDER BY ${key} ${range.reverse ? "DESC" : "ASC"}`;
  if (range.limit !== undefined) {
    q += " LIMIT ?";
    params.push(range.limit);
  }
  return q;
}

class CelldTables implements ObjectTables {
  readonly format = "celld";
  readonly scope: string;
  constructor(scope: string) {
    this.scope = scope;
  }
  init(exec: Exec, actorName?: string): void {
    for (const ddl of CELLD_SCHEMA) exec(ddl);
    if (actorName !== undefined)
      exec("INSERT OR IGNORE INTO _cf_METADATA (scope, actor_name) VALUES (?, ?)", [
        this.scope,
        actorName,
      ]);
  }
  kvGet(exec: Exec, key: string) {
    const r = exec("SELECT v FROM _cf_KV WHERE scope = ? AND k = ?", [this.scope, key]);
    return r.rows.length ? bytes(r.rows[0][0]) : undefined;
  }
  kvPut(exec: Exec, key: string, value: Uint8Array) {
    exec("INSERT OR REPLACE INTO _cf_KV (scope, k, v) VALUES (?, ?, ?)", [this.scope, key, value]);
  }
  kvDelete(exec: Exec, key: string) {
    return exec("DELETE FROM _cf_KV WHERE scope = ? AND k = ?", [this.scope, key]).rowsWritten > 0;
  }
  *kvList(exec: Exec, range: KvRange): Iterable<[string, Uint8Array]> {
    const params: unknown[] = [this.scope];
    const q = `SELECT k, v FROM _cf_KV${rangeSql("k", range, ["scope = ?"], params)}`;
    for (const [k, v] of exec(q, params).rows) yield [k as string, bytes(v)];
  }
  kvDeleteAll(exec: Exec) {
    exec("DELETE FROM _cf_KV WHERE scope = ?", [this.scope]);
  }
  alarm(exec: Exec): AlarmRow | null {
    const r = exec(
      // generation is a 64-bit random(): read as text (beyond JS's safe integers)
      "SELECT at_ms, retry, counted_retry, CAST(generation AS TEXT) FROM _cf_ALARM WHERE scope = ?",
      [this.scope],
    ).rows[0];
    return r
      ? { at: Number(r[0]), retry: Number(r[1]), counted: Number(r[2]), generation: String(r[3]) }
      : null;
  }
  setAlarm(exec: Exec, at: number) {
    exec(
      // celld's statement: counters reset, a new random generation
      "INSERT INTO _cf_ALARM(scope,at_ms,retry,counted_retry,generation) VALUES(?,?,0,0,random()) ON CONFLICT(scope) DO UPDATE SET at_ms=excluded.at_ms, retry=0, counted_retry=0, generation=random()",
      [this.scope, at],
    );
  }
  deleteAlarm(exec: Exec, at?: number) {
    if (at === undefined) exec("DELETE FROM _cf_ALARM WHERE scope = ?", [this.scope]);
    else exec("DELETE FROM _cf_ALARM WHERE scope = ? AND at_ms = ?", [this.scope, at]);
  }
  retryAlarm(exec: Exec, at: number) {
    exec(
      "UPDATE _cf_ALARM SET at_ms = ?, retry = retry + 1, counted_retry = counted_retry + 1 WHERE scope = ?",
      [at, this.scope],
    );
  }
  storedAlarm(exec: Exec) {
    const at = tryRead(
      () => exec("SELECT at_ms FROM _cf_ALARM WHERE scope = ?", [this.scope]).rows[0]?.[0],
    );
    return at == null ? null : Number(at);
  }
  storedName(exec: Exec) {
    const n = tryRead(
      () => exec("SELECT actor_name FROM _cf_METADATA WHERE scope = ?", [this.scope]).rows[0]?.[0],
    );
    return n == null ? undefined : String(n);
  }
  /**
   * celld keeps no bookmarks and its tables have no place for one: the counter lives in memory,
   * starting from the clock in microseconds, so a later session's bookmarks still sort after an
   * earlier one's (workerd's guarantee, which it keeps in a table).
   */
  #bookmark: bigint | undefined;
  nextBookmark(_exec: Exec): bigint {
    this.#bookmark =
      this.#bookmark === undefined ? BigInt(Date.now()) * 1000n : this.#bookmark + 1n;
    return this.#bookmark;
  }
  rescope(exec: Exec) {
    for (const table of ["_cf_KV", "_cf_ALARM", "_cf_METADATA"])
      tryRead(() =>
        exec(`UPDATE ${table} SET scope = ? WHERE scope <> ?`, [this.scope, this.scope]),
      );
  }
}

/** workerd's `_cf_METADATA` keys: the alarm (nanoseconds since the epoch). */
const ALARM_KEY = 1;
/**
 * The name the object was addressed by, which CellB recorded here before (statewalker/cellb.dev#274).
 * workerd records none in the object: it keeps the name with the alarm (`_cf_ALARM.actor_name` of
 * the namespace's metadata.sqlite), and so does CellB now (core/alarms.ts). Still read, for objects
 * stored before.
 */
const NAME_KEY = 0x63656c6c; // "cell"
/** workerd's `_cf_METADATA` key of its local development bookmark (an integer). */
const BOOKMARK_KEY = 2;

// Spelled as workerd's (util/sqlite-kv.c++, util/sqlite-metadata.c++): SQLite keeps the text in
// sqlite_master, so a new file's schema is byte for byte a `workerd serve --data-dir` one's.
const KV_TABLE =
  "CREATE TABLE IF NOT EXISTS _cf_KV (\n        key TEXT PRIMARY KEY,\n        value BLOB\n      ) WITHOUT ROWID";
const METADATA_TABLE =
  "CREATE TABLE IF NOT EXISTS _cf_METADATA (\n        key INTEGER PRIMARY KEY,\n        value BLOB\n      )";

/** Whether a statement failed because a table it names does not exist (yet). */
const noTable = (e: unknown) => /no such table/i.test(String((e as Error)?.message ?? e));
/** A read of a table that may not exist yet: `empty` when it does not. */
const orEmpty = <T>(read: () => T, empty: T): T => {
  try {
    return read();
  } catch (e) {
    if (noTable(e)) return empty;
    throw e;
  }
};

/**
 * workerd's tables are created on first use, as workerd creates them (statewalker/cellb.dev#279):
 * `_cf_KV` with the first KV write, `_cf_METADATA` with the first alarm. Opening or reading an
 * object writes nothing. A write tries its statement first and creates the table only when it is
 * missing: a DDL statement before every write would also drop the driver's prepared statements.
 */
class WorkerdTables implements ObjectTables {
  readonly format = "workerd";
  /** The retry state of the alarm stored now, as workerd keeps it: in memory. */
  #retry = { retry: 0, counted: 0, generation: 0 };
  init(_exec: Exec, _actorName?: string): void {
    // workerd writes nothing at open; the name goes with the alarm, in the namespace's index
  }
  /** Runs a write, creating the table it needs first if it does not exist yet. */
  #write<T>(exec: Exec, ddl: string, write: () => T): T {
    try {
      return write();
    } catch (e) {
      if (!noTable(e)) throw e;
      exec(ddl);
      return write();
    }
  }
  kvGet(exec: Exec, key: string) {
    const r = orEmpty(() => exec("SELECT value FROM _cf_KV WHERE key = ?", [key]).rows, []);
    return r.length ? bytes(r[0][0]) : undefined;
  }
  kvPut(exec: Exec, key: string, value: Uint8Array) {
    this.#write(exec, KV_TABLE, () =>
      exec("INSERT OR REPLACE INTO _cf_KV (key, value) VALUES (?, ?)", [key, value]),
    );
  }
  kvDelete(exec: Exec, key: string) {
    return orEmpty(() => exec("DELETE FROM _cf_KV WHERE key = ?", [key]).rowsWritten > 0, false);
  }
  *kvList(exec: Exec, range: KvRange): Iterable<[string, Uint8Array]> {
    const params: unknown[] = [];
    const q = `SELECT key, value FROM _cf_KV${rangeSql("key", range, [], params)}`;
    for (const [k, v] of orEmpty(() => exec(q, params).rows, [])) yield [k as string, bytes(v)];
  }
  kvDeleteAll(exec: Exec) {
    orEmpty(() => exec("DELETE FROM _cf_KV"), undefined);
  }
  #at(exec: Exec): number | null {
    // Nanoseconds exceed JS's safe integers (node:sqlite refuses to read them as numbers).
    const v = orEmpty(
      () =>
        exec("SELECT CAST(value AS TEXT) FROM _cf_METADATA WHERE key = ?", [ALARM_KEY])
          .rows[0]?.[0],
      undefined,
    );
    return v == null ? null : Number(BigInt(String(v)) / 1_000_000n);
  }
  alarm(exec: Exec): AlarmRow | null {
    const at = this.#at(exec);
    if (at === null) return null;
    const { retry, counted, generation } = this.#retry;
    return { at, retry, counted, generation: `${at}:${generation}` };
  }
  #writeAlarm(exec: Exec, at: number | null) {
    this.#write(exec, METADATA_TABLE, () =>
      exec("INSERT OR REPLACE INTO _cf_METADATA (key, value) VALUES (?, ?)", [
        ALARM_KEY,
        at === null ? null : BigInt(Math.trunc(at)) * 1_000_000n,
      ]),
    );
  }
  setAlarm(exec: Exec, at: number) {
    this.#writeAlarm(exec, at);
    this.#retry = { retry: 0, counted: 0, generation: this.#retry.generation + 1 };
  }
  deleteAlarm(exec: Exec, at?: number) {
    if (at !== undefined && this.#at(exec) !== at) return;
    // No alarm table: no alarm to delete, and nothing to create.
    if (this.#at(exec) === null && !this.#hasMetadata(exec)) return;
    this.#writeAlarm(exec, null);
  }
  retryAlarm(exec: Exec, at: number) {
    this.#writeAlarm(exec, at);
    this.#retry = {
      ...this.#retry,
      retry: this.#retry.retry + 1,
      counted: this.#retry.counted + 1,
    };
  }
  storedAlarm(exec: Exec) {
    return tryRead(() => this.#at(exec)) ?? null;
  }
  #hasMetadata(exec: Exec): boolean {
    return (
      exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_cf_METADATA'").rows
        .length > 0
    );
  }
  storedName(exec: Exec) {
    const v = tryRead(
      () => exec("SELECT value FROM _cf_METADATA WHERE key = ?", [NAME_KEY]).rows[0]?.[0],
    );
    return v == null ? undefined : new TextDecoder().decode(bytes(v));
  }
  rescope(exec: Exec) {
    // workerd's tables have no scope: a facet's database is its own lane. A facet of loaded code
    // that CellB 0.29 kept in celld's tables in this format (its isolate ran celld's) moves to
    // workerd's here, on its first open.
    const celld = exec(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_cf_KV' AND sql LIKE '%scope%'",
    ).rows.length;
    if (!celld) return;
    exec("SAVEPOINT cellb_from_celld"); // all or nothing
    try {
      this.#fromCelld(exec);
      exec("RELEASE cellb_from_celld");
    } catch (e) {
      exec("ROLLBACK TO cellb_from_celld");
      exec("RELEASE cellb_from_celld");
      throw e;
    }
  }
  /** Moves celld's KV rows and alarm into workerd's tables; celld's tables and triggers go. */
  #fromCelld(exec: Exec) {
    const rows = exec("SELECT k, v FROM _cf_KV ORDER BY rowid").rows;
    const at = tryRead(
      () => exec("SELECT max(at_ms) FROM _cf_ALARM WHERE at_ms IS NOT NULL").rows[0]?.[0],
    );
    for (const t of ["_cf_WAKE_insert", "_cf_WAKE_update", "_cf_WAKE_delete"])
      exec(`DROP TRIGGER IF EXISTS ${t}`);
    for (const t of ["_cf_KV", "_cf_ALARM", "_cf_METADATA", "_cf_FACETS", "_cf_WAKE"])
      exec(`DROP TABLE IF EXISTS ${t}`);
    if (rows.length) {
      exec(KV_TABLE);
      for (const [k, v] of rows)
        exec("INSERT OR REPLACE INTO _cf_KV (key, value) VALUES (?, ?)", [k, bytes(v)]);
    }
    if (at != null) this.#writeAlarm(exec, Number(at));
  }
  /** workerd's ActorSqlite::getCurrentBookmark(): one more than the stored one, else 0. */
  nextBookmark(exec: Exec): bigint {
    const v = orEmpty(
      () =>
        exec("SELECT CAST(value AS TEXT) FROM _cf_METADATA WHERE key = ?", [BOOKMARK_KEY])
          .rows[0]?.[0],
      undefined,
    );
    const next = v == null ? 0n : BigInt(String(v)) + 1n;
    this.#write(exec, METADATA_TABLE, () =>
      exec("INSERT OR REPLACE INTO _cf_METADATA (key, value) VALUES (?, ?)", [BOOKMARK_KEY, next]),
    );
    return next;
  }
}
