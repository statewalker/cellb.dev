import type { ValueCodec } from "../ports.js";
import { serialize } from "../v8/serialize.js";
import { asyncSlot, syncSlot } from "./async-context.js";
import { cloneValue } from "./error-serialization.js";
import type { InputGate } from "./gates.js";
import { type IoContext, inIoContext, ioContextOf } from "./io-context.js";
import { type Exec, type ObjectTables, objectTables } from "./object-tables.js";
import type { SqlStorage } from "./sql-storage.js";

export interface ListOptions {
  start?: string;
  startAfter?: string;
  end?: string;
  prefix?: string;
  reverse?: boolean;
  limit?: number;
}

/**
 * `EXPORT` and `STUB` of core/handles.ts, by their registered names: importing handles.ts here is
 * a cycle. Stubs are left to the codec's host objects, which store `ctx.exports.X({ props })`
 * and refuse any other stub with workerd's reason.
 */
const EXPORT = Symbol.for("cellb.export");
const STUB = Symbol.for("cellb.stub");
const isStub = (v: unknown): boolean =>
  !!v &&
  (typeof v === "object" || typeof v === "function") &&
  ((v as Record<symbol, unknown>)[EXPORT] !== undefined ||
    (v as Record<symbol, unknown>)[STUB] === true);
const withoutStoredStubs = (v: unknown): unknown =>
  isStub(v)
    ? null
    : Array.isArray(v)
      ? v.map(withoutStoredStubs)
      : v && Object.getPrototypeOf(v) === Object.prototype
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withoutStoredStubs(x)]))
        : v;

/**
 * Synchronous KV API of SQLite-backed objects (`ctx.storage.kv`), with V8-serialized values, in
 * the object's internal tables as celld or workerd lays them out (object-tables.ts).
 */
export class SyncKvStorage {
  #sql: SqlStorage;
  #codec: ValueCodec;
  #ready = false;
  /** The object's internal tables. */
  readonly tables: ObjectTables;
  /** The name the object was addressed by: recorded in the tables' metadata. */
  actorName: string | undefined;
  readonly exec: Exec;

  constructor(
    sql: SqlStorage,
    codec: ValueCodec,
    tables: ObjectTables = objectTables("celld", ""),
  ) {
    this.#sql = sql;
    this.#codec = codec;
    this.tables = tables;
    this.exec = (q, params) => sql.internalExec(q, params);
    sql.rolledBack.add(() => {
      this.#ready = false; // the table may have been created inside the rolled-back transaction
    });
  }
  #init(): void {
    if (this.#ready) return;
    this.tables.init(this.exec, this.actorName);
    this.#ready = true;
  }
  get<T = unknown>(key: string): T | undefined {
    this.#init();
    const v = this.tables.kvGet(this.exec, key);
    return v === undefined ? undefined : (this.#codec.decode(v) as T);
  }
  put(key: string, value: unknown): void {
    this.#init();
    // `undefined` is a storable value here (an entry of put({ … }), kv.put()); what structured
    // clone refuses is a DataCloneError, as on workerd.
    // ctx.exports.X({ props }) stubs are left to the codec, which stores them (workerd).
    try {
      cloneValue(withoutStoredStubs(value), !!this.#codec.enhancedErrors);
    } catch (e) {
      // A DataCloneError worded as V8 (workerd) words it, by cellb's V8 serializer:
      // SpiderMonkey says "Function object could not be cloned." for V8's "() => 1 could not be
      // cloned.".
      try {
        serialize(withoutStoredStubs(value));
      } catch (v8) {
        throw new DOMException((v8 as Error).message, "DataCloneError");
      }
      // Browsers prefix the engine message ("Failed to execute 'structuredClone' on …: ").
      throw new DOMException(
        (e as Error).message.replace(/^Failed to execute '[^']+' on '[^']+': /, ""),
        "DataCloneError",
      );
    }
    this.#sql.checkWrite();
    this.tables.kvPut(this.exec, key, this.#codec.encode(value));
  }
  delete(key: string): boolean {
    this.#init();
    this.#sql.checkWrite();
    return this.tables.kvDelete(this.exec, key);
  }
  /**
   * Only one list() iterator is live at a time, as in workerd: a new call invalidates the
   * previous one, which throws on its next step.
   */
  list<T = unknown>(opts: ListOptions = {}): IterableIterator<[string, T]> {
    const generation = ++this.#listGeneration;
    const live = () => {
      if (generation !== this.#listGeneration)
        throw new Error(
          "kv.list() iterator was invalidated because a new call to kv.list() was started. " +
            "Only one kv.list() iterator can exist at a time.",
        );
    };
    const rows = this.#rows<T>(opts);
    return (function* () {
      live();
      for (const row of rows) {
        yield row;
        live();
      }
    })();
  }
  #listGeneration = 0;
  *#rows<T>(opts: ListOptions): IterableIterator<[string, T]> {
    this.#init();
    for (const [k, v] of this.tables.kvList(this.exec, opts)) yield [k, this.#codec.decode(v) as T];
  }
  deleteAll(): void {
    this.#init();
    this.#sql.checkWrite();
    this.tables.kvDeleteAll(this.exec);
  }
}

/** Methods shared by `ctx.storage` and the `txn` object of `transaction()`. */
export class AsyncKvApi {
  protected kv: SyncKvStorage;
  protected gate: InputGate;
  constructor(kv: SyncKvStorage, gate: InputGate) {
    this.kv = kv;
    this.gate = gate;
  }
  /**
   * Every async storage op runs at once, as workerd's SQLite-backed storage runs it (the code
   * after an unawaited `put()` sees the write), and closes the input gate until its continuation
   * completes. Its error rejects the promise.
   */
  protected op<T>(fn: () => T): Promise<T> {
    let result: { value: T } | { error: unknown };
    try {
      result = { value: fn() };
    } catch (error) {
      result = { error };
    }
    return this.gate.runClosed(async () => {
      await Promise.resolve();
      if ("error" in result) throw result.error;
      return result.value;
    });
  }
  /** An async op that writes (`ctx.storage` holds it back while another event's transaction is open). */
  protected writeOp<T>(fn: () => T): Promise<T> {
    return this.op(fn);
  }
  get<T = unknown>(key: string): Promise<T | undefined>;
  get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  get(keyOrKeys: string | string[]): Promise<unknown> {
    return this.op(() => {
      if (!Array.isArray(keyOrKeys)) return this.kv.get(keyOrKeys);
      checkKeys(keyOrKeys);
      const m = new Map<string, unknown>();
      for (const k of [...keyOrKeys].sort()) {
        const v = this.kv.get(k);
        if (v !== undefined) m.set(k, v);
      }
      return m;
    });
  }
  put(key: string, value: unknown): Promise<void>;
  put(entries: Record<string, unknown>): Promise<void>;
  put(keyOrEntries: string | Record<string, unknown>, value?: unknown): Promise<void> {
    return this.writeOp(() => {
      if (typeof keyOrEntries === "string") {
        // workerd (api/actor-state.c++): put(key, undefined) is refused; put({ k: undefined }) not.
        if (value === undefined) throw new TypeError("put() called with undefined value.");
        return this.kv.put(keyOrEntries, value);
      }
      const entries = Object.entries(keyOrEntries);
      checkKeys(entries.map(([k]) => k));
      // workerd's putMultiple drops fields whose value is undefined: nothing is stored for them.
      for (const [k, v] of entries) if (v !== undefined) this.kv.put(k, v);
    });
  }
  delete(key: string): Promise<boolean>;
  delete(keys: string[]): Promise<number>;
  delete(keyOrKeys: string | string[]): Promise<boolean | number> {
    return this.writeOp(() => {
      if (!Array.isArray(keyOrKeys)) return this.kv.delete(keyOrKeys);
      checkKeys(keyOrKeys);
      return keyOrKeys.filter((k) => this.kv.delete(k)).length;
    });
  }
  list<T = unknown>(opts?: ListOptions): Promise<Map<string, T>> {
    if (opts?.start !== undefined && opts.startAfter !== undefined)
      return Promise.reject(
        new TypeError("list() cannot be called with both start and startAfter values."),
      );
    return this.op(() => new Map(this.kv.list<T>(opts)));
  }
}

// celld sets no limit on the number of keys of one get/put/delete (storage-details).
function checkKeys(_keys: string[]): void {}

export class DurableObjectTransaction extends AsyncKvApi {
  rolledBack = false;
  rollback(): void {
    this.rolledBack = true;
  }
}

/** `ctx.storage` of a SQLite-backed Durable Object. */
export class DurableObjectStorage extends AsyncKvApi {
  readonly sql: SqlStorage;
  readonly kv: SyncKvStorage;
  #sync: () => Promise<void>;

  constructor(sql: SqlStorage, kv: SyncKvStorage, gate: InputGate, sync: () => Promise<void>) {
    super(kv, gate);
    this.sql = sql;
    sql.rolledBack.add(() => {
      this.#metaReady = false;
    });
    this.kv = kv;
    this.#sync = sync;
    sql.outsideTransaction = () => this.#otherEvent();
    sql.foreignObject = () => this.#foreign();
    sql.kvColumn = kv.tables.format === "workerd" ? "key" : "scope";
  }
  /**
   * Async writes from another event wait while a transaction() is open, as that event would on
   * workerd: they would otherwise land in its savepoint and be undone if it rolls back. Reads do
   * not wait: an event may await, inside its transaction, a read another event started (a
   * memoized load). Events are told apart by the token `runEvent()` gives each one, which needs
   * async context; without it nothing waits.
   */
  protected override op<T>(fn: () => T): Promise<T> {
    // Inside transactionSync() the gate is left as it is: the op is part of the closure's work.
    return this.sql.inTransactionSync ? now(fn) : super.op(fn);
  }
  protected override writeOp<T>(fn: () => T): Promise<T> {
    // Inside transactionSync() the op runs in its savepoint: a throw in the closure rolls it
    // back with the SQL. Otherwise it runs at once too, unless it must wait for another event's
    // transaction.
    if (this.sql.inTransactionSync) return now(fn);
    if (!this.#waitFor()) return this.op(fn);
    return this.gate.runClosed(async () => {
      await Promise.resolve();
      if (this.#waitFor()) {
        // On workerd such a wait cannot end if the transaction awaits this very write: say so.
        const slow = setTimeout(
          () =>
            console.warn(
              "cellb: a storage write from another event has waited 5 s for an open storage.transaction(); does the transaction await it?",
            ),
          5000,
        );
        try {
          for (let done = this.#waitFor(); done; done = this.#waitFor()) await done;
        } finally {
          clearTimeout(slow);
        }
      }
      return fn();
    });
  }
  #events = asyncSlot("cellb.event");
  #txnOwner: unknown;
  /** Runs one event's handler under a token of its own (the object host delivers through it). */
  runEvent<R>(fn: () => R): R {
    const run = () => (this.#events ? this.#events.run({}, fn) : fn());
    return currentObject.run(this, run);
  }
  /** Called from an event of another Durable Object (as far as async context tells). */
  #foreign(): boolean {
    const current = currentObject.get();
    return current !== undefined && current !== this;
  }
  /** The open transaction's end, when a write from the calling event must wait for it. */
  #waitFor(): Promise<void> | undefined {
    return this.#otherEvent() ? this.#txnDone : undefined;
  }
  /** Called from an event other than the one whose transaction() is open now. */
  #otherEvent(): boolean {
    return (
      this.#txnDepth > 0 && this.#events !== undefined && this.#events.get() !== this.#txnOwner
    );
  }
  deleteAll(): Promise<void> {
    return this.writeOp(() => {
      this.kv.deleteAll();
      // deleteAll() also deletes the alarm, as on Cloudflare, unless `delete_all_preserves_alarm`.
      if (!this.deleteAllPreservesAlarm) this.clearAlarmSync();
      const tables = this.sql.internalExec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
      ).rows;
      for (const [name] of tables)
        this.sql.internalExec(`DROP TABLE IF EXISTS "${String(name).replace(/"/g, '""')}"`);
    });
  }
  transactionSync<T>(fn: () => T): T {
    return this.sql.transactionSync(fn);
  }
  /** The last async transaction() queued: each one starts once the one before has settled. */
  #transactions: Promise<unknown> = Promise.resolve();
  /**
   * Async transaction spanning awaits: the input gate stays closed (no other
   * event can interleave writes into the savepoint) and auto-commit is held.
   *
   * Transactions of one object run one after another, as on workerd. The gate alone does not
   * order them: events already past it (Miniflare's D1 object awaits each request's body
   * first) opened their savepoints into each other, and one's rollback undid the other's
   * writes.
   *
   * A transaction() awaited inside another's closure nests, as on workerd, and runs at once on
   * a savepoint of its own. Telling it apart from another event's call needs async context
   * (AsyncLocalStorage on Node, or the engine's AsyncContext); without it, such a call waits
   * for its parent forever: use the `txn` argument there.
   */
  #txnScope = asyncSlot("cellb.storage.transaction");
  #txnDepth = 0;
  /** Settles when the transaction open now (the outermost one) ends. */
  #txnDone: Promise<void> | undefined;
  /** A token per transaction open now; its closure runs with it in `#txnScope`. */
  #openTxns = new Set<object>();
  transaction<T>(closure: (txn: DurableObjectTransaction) => Promise<T>): Promise<T> {
    // Nested: inside the closure of a transaction still open. (A call its closure left running
    // after returning queues like any other.)
    const parent = this.#txnScope?.get();
    if (parent && this.#openTxns.has(parent as object)) return this.#transaction(closure);
    const run = () => this.#transaction(closure);
    const result = this.#transactions.then(run, run);
    this.#transactions = result.catch(() => {});
    return result;
  }
  #transaction<T>(closure: (txn: DurableObjectTransaction) => Promise<T>): Promise<T> {
    return this.gate.runClosed(async () => {
      const release = this.sql.hold();
      let ended: (() => void) | undefined;
      if (this.#txnDepth === 0) {
        this.#txnDone = new Promise<void>((r) => (ended = r));
        this.#txnOwner = this.#events?.get();
      }
      const depth = ++this.#txnDepth;
      const sp = `_cf_atx${depth}`;
      this.sql.internalExec(`SAVEPOINT ${sp}`);
      const txn = new DurableObjectTransaction(this.kv, this.gate);
      const token = {};
      this.#openTxns.add(token);
      try {
        const scope = this.#txnScope;
        const r = await (scope ? scope.run(token, () => closure(txn)) : closure(txn));
        if (this.#txnDepth !== depth)
          console.warn(
            "cellb: a storage.transaction() ended while one nested in it was still running; await nested transactions",
          );
        if (txn.rolledBack) this.#rollbackTo(sp);
        else this.sql.internalExec(`RELEASE ${sp}`);
        return r;
      } catch (e) {
        this.#rollbackTo(sp);
        throw e;
      } finally {
        this.#openTxns.delete(token);
        this.#txnDepth--;
        release();
        if (ended) {
          this.#txnDone = undefined;
          ended();
        }
      }
    });
  }
  #rollbackTo(sp: string): void {
    this.sql.internalExec(`ROLLBACK TO ${sp}`);
    this.sql.internalExec(`RELEASE ${sp}`);
    for (const f of this.sql.rolledBack) f(); // tables created inside may be gone
  }
  /** Resolves once all writes so far are durable (the output gate barrier). */
  sync(): Promise<void> {
    return this.#sync();
  }
  /**
   * A bookmark of the database's state now, as `workerd serve` makes them for local development
   * (ActorSqlite::getCurrentBookmark()): a counter that advances with every call and is stored
   * with the object, so later bookmarks sort after earlier ones, also across restarts.
   */
  getCurrentBookmark(): Promise<string> {
    return this.writeOp(() => {
      const n = this.kv.tables.nextBookmark(this.kv.exec);
      // workerd divides by UINT32_MAX (not 2^32), and pads each part to 8 hex digits.
      const max = 0xffffffffn;
      const hex = (v: bigint) => (v % 0x100000000n).toString(16).padStart(8, "0");
      return `${hex(n / max)}-${hex(n % max)}-${hex(0n)}-${"0".repeat(32)}`;
    });
  }
  /** workerd's local storage has no point-in-time recovery. */
  getBookmarkForTime(_timestamp: number | Date): Promise<string> {
    return Promise.reject(new Error(NO_PITR));
  }
  onNextSessionRestoreBookmark(_bookmark: string): Promise<string> {
    return Promise.reject(new Error(NO_PITR));
  }
  /** A primary database is always at its latest bookmark: resolves at once, as on workerd. */
  waitForBookmark(_bookmark: string): Promise<void> {
    return this.op(() => {});
  }
  /** `delete_all_preserves_alarm`: deleteAll() leaves the alarm in place. */
  deleteAllPreservesAlarm = false;
  /** celld's harness hands its storage "scope" to engine ops; here it is the storage itself. */
  get _scope(): this {
    return this;
  }
  /** Called whenever the stored alarm changes (the runtime schedules it). */
  onAlarmChange: (at: number | null) => void = () => {};

  #metaReady = false;
  #meta(): void {
    if (this.#metaReady) return;
    this.kv.tables.init(this.kv.exec, this.kv.actorName);
    this.#metaReady = true;
  }
  /**
   * The alarm row as celld keeps it (storage.rs): due time, failure counters, and a random
   * generation that changes with every setAlarm() — so a handler's own change is detected.
   */
  alarmRowSync(): { at: number; retry: number; counted: number; generation: string } | null {
    this.#meta();
    return this.kv.tables.alarm(this.kv.exec);
  }
  /** The alarm being handled: getAlarm() reads null until the handler changes the alarm. */
  #active: { generation: string } | undefined;
  beginAlarm(row: { generation: string }): void {
    this.#active = { generation: row.generation };
  }
  /**
   * After the handler (celld's finish_alarm_handler): unless the handler changed the alarm,
   * success deletes it and failure reschedules it with backoff (2 s << min(retry, 6)) —
   * abandoned after 6 counted failures. Returns the alarm now stored.
   */
  finishAlarm(
    fired: { at: number; generation: string },
    succeeded: boolean,
    now: number,
  ): number | null {
    this.#active = undefined;
    const cur = this.alarmRowSync();
    if (!cur || cur.generation !== fired.generation) return cur?.at ?? null;
    if (succeeded) {
      this.kv.tables.deleteAlarm(this.kv.exec, fired.at);
    } else if (cur.counted >= 6) {
      this.kv.tables.deleteAlarm(this.kv.exec);
    } else {
      const at = now + 2_000 * 2 ** Math.min(Math.max(cur.retry, 0), 6);
      this.kv.tables.retryAlarm(this.kv.exec, at);
    }
    const after = this.alarmRowSync()?.at ?? null;
    this.onAlarmChange(after);
    return after;
  }
  /** Synchronous read of the stored alarm (ms since epoch) or null (null while it is handled). */
  alarmSync(): number | null {
    const row = this.alarmRowSync();
    if (row && this.#active && this.#active.generation === row.generation) return null;
    return row ? row.at : null;
  }
  /** One alarm per object, in the object's tables (same transaction as the event's writes). */
  getAlarm(_opts?: unknown): Promise<number | null> {
    return this.op(() => this.alarmSync());
  }
  /** Whether the object's class has an alarm() handler (its host tells); unknown: it has. */
  hasAlarmHandler: () => boolean = () => true;
  setAlarm(scheduledTime: number | Date, _opts?: unknown): Promise<void> {
    // As workerd (api/actor-state.c++, jsg's Date): a number or a Date, a valid one, and only
    // for a class with an alarm() handler.
    if (typeof scheduledTime !== "number" && !(scheduledTime instanceof Date))
      return Promise.reject(
        new TypeError(
          "Failed to execute 'setAlarm' on 'DurableObjectStorage': parameter 1 is not of type 'date'.",
        ),
      );
    const at = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
    if (!Number.isFinite(at))
      return Promise.reject(
        new TypeError("The value cannot be converted because it is not a valid Date."),
      );
    if (!this.hasAlarmHandler())
      return Promise.reject(
        new TypeError(
          "Your Durable Object class must have an alarm() handler in order to call setAlarm()",
        ),
      );
    return this.writeOp(() => {
      this.#meta();
      this.kv.tables.setAlarm(this.kv.exec, at);
      this.onAlarmChange(at);
    });
  }
  /** setAlarm() inside a synchronous transaction (celld's harness ops). */
  setAlarmSync(at: number): void {
    this.#meta();
    this.kv.tables.setAlarm(this.kv.exec, at);
    this.onAlarmChange(at);
  }
  deleteAlarm(_opts?: unknown): Promise<void> {
    return this.writeOp(() => this.clearAlarmSync());
  }
  clearAlarmSync(): void {
    this.#meta();
    this.kv.tables.deleteAlarm(this.kv.exec);
    this.onAlarmChange(null);
  }
}

/**
 * The storage of the Durable Object whose event runs now, where async context tells. Without it
 * (a browser without AsyncContext), while an event's handler runs synchronously: up to its first
 * `await`, which is where a cursor stashed by another object is touched and a timer is set
 * before blockConcurrencyWhile() (wd-sql, wd-actor-block-concurrency-timer); unknown after.
 */
const currentObject = asyncSlot("cellb.object") ?? syncSlot("cellb.object");

/** The storage of the Durable Object whose event runs now, where async context tells. */
export function currentStorage(): DurableObjectStorage | undefined {
  return currentObject.get() as DurableObjectStorage | undefined;
}

const objectIds = new WeakMap<DurableObjectStorage, string>();
/** Records the id of the Durable Object `storage` is (object-host.ts). */
export function setObjectIdOf(storage: DurableObjectStorage, id: string): void {
  objectIds.set(storage, id);
}
/** The id of the Durable Object `storage` is: what workerd's errors of its RPCs name. */
export function objectIdOf(storage: DurableObjectStorage | undefined): string | undefined {
  return storage && objectIds.get(storage);
}

/**
 * Runs `fn` as an event of the object `storage` belongs to (none: outside any object), as workerd
 * re-enters the I/O context an RpcTarget was sent from to call it: in its instance's I/O context
 * (core/io-context.ts), or, sent from no object, in `request`'s, the stateless request that sent
 * it (statewalker/cellb.dev#597); none CellB knows without one.
 */
export function runAsObject<R>(
  storage: DurableObjectStorage | undefined,
  fn: () => R,
  request?: IoContext,
): R {
  return inIoContext(storage ? ioContextOf(storage) : request, () =>
    currentObject.run(storage, fn),
  );
}

const NO_PITR = "This Durable Object's storage back-end does not implement point-in-time recovery.";

/** Runs `fn` now; its result or error as a promise. */
function now<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (e) {
    return Promise.reject(e);
  }
}
