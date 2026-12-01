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
}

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
 * The name the object was addressed by. workerd records none; CellB needs it to give
 * `ctx.id.name` back when an alarm wakes an object by id, and workerd reads only keys 1 and 2.
 */
const NAME_KEY = 0x63656c6c; // "cell"

const WORKERD_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS _cf_KV (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS _cf_METADATA (key INTEGER PRIMARY KEY, value BLOB)",
];

class WorkerdTables implements ObjectTables {
  readonly format = "workerd";
  /** The retry state of the alarm stored now, as workerd keeps it: in memory. */
  #retry = { retry: 0, counted: 0, generation: 0 };
  init(exec: Exec, actorName?: string): void {
    for (const ddl of WORKERD_SCHEMA) exec(ddl);
    if (actorName !== undefined)
      exec("INSERT OR IGNORE INTO _cf_METADATA (key, value) VALUES (?, ?)", [
        NAME_KEY,
        new TextEncoder().encode(actorName),
      ]);
  }
  kvGet(exec: Exec, key: string) {
    const r = exec("SELECT value FROM _cf_KV WHERE key = ?", [key]);
    return r.rows.length ? bytes(r.rows[0][0]) : undefined;
  }
  kvPut(exec: Exec, key: string, value: Uint8Array) {
    exec("INSERT OR REPLACE INTO _cf_KV (key, value) VALUES (?, ?)", [key, value]);
  }
  kvDelete(exec: Exec, key: string) {
    return exec("DELETE FROM _cf_KV WHERE key = ?", [key]).rowsWritten > 0;
  }
  *kvList(exec: Exec, range: KvRange): Iterable<[string, Uint8Array]> {
    const params: unknown[] = [];
    const q = `SELECT key, value FROM _cf_KV${rangeSql("key", range, [], params)}`;
    for (const [k, v] of exec(q, params).rows) yield [k as string, bytes(v)];
  }
  kvDeleteAll(exec: Exec) {
    exec("DELETE FROM _cf_KV");
  }
  #at(exec: Exec): number | null {
    // Nanoseconds exceed JS's safe integers (node:sqlite refuses to read them as numbers).
    const v = exec("SELECT CAST(value AS TEXT) FROM _cf_METADATA WHERE key = ?", [ALARM_KEY])
      .rows[0]?.[0];
    return v == null ? null : Number(BigInt(String(v)) / 1_000_000n);
  }
  alarm(exec: Exec): AlarmRow | null {
    const at = this.#at(exec);
    if (at === null) return null;
    const { retry, counted, generation } = this.#retry;
    return { at, retry, counted, generation: `${at}:${generation}` };
  }
  #write(exec: Exec, at: number | null) {
    exec("INSERT OR REPLACE INTO _cf_METADATA (key, value) VALUES (?, ?)", [
      ALARM_KEY,
      at === null ? null : BigInt(Math.trunc(at)) * 1_000_000n,
    ]);
  }
  setAlarm(exec: Exec, at: number) {
    this.#write(exec, at);
    this.#retry = { retry: 0, counted: 0, generation: this.#retry.generation + 1 };
  }
  deleteAlarm(exec: Exec, at?: number) {
    if (at !== undefined && this.#at(exec) !== at) return;
    this.#write(exec, null);
  }
  retryAlarm(exec: Exec, at: number) {
    this.#write(exec, at);
    this.#retry = {
      ...this.#retry,
      retry: this.#retry.retry + 1,
      counted: this.#retry.counted + 1,
    };
  }
  storedAlarm(exec: Exec) {
    return tryRead(() => this.#at(exec)) ?? null;
  }
  storedName(exec: Exec) {
    const v = tryRead(
      () => exec("SELECT value FROM _cf_METADATA WHERE key = ?", [NAME_KEY]).rows[0]?.[0],
    );
    return v == null ? undefined : new TextDecoder().decode(bytes(v));
  }
  rescope(_exec: Exec) {
    // workerd's tables have no scope: a facet's database is its own lane
  }
}
