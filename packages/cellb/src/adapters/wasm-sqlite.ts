import { splitSqlStatements } from "../core/sql-split.js";
import { type StoredData, storedFormatOf } from "../core/storage-format.js";
import {
  DataDirLayout,
  FACET_INDEX_MAGIC,
  heldUnder,
  isPathComponent,
  moveFromFormerKey,
  moveLegacyAlarms,
  moveLegacyDatabases,
  openAlarmTable,
  removeLegacyRecord,
} from "../core/workerd-layout.js";
import { isWorkerdAlarmIndex, workerdStatePath } from "../core/workerd-state.js";
import { facetDigest, facetPoolName, isIsolatePoolOf } from "../isolate/pool-name.js";
import type { FormerKey, OpenCellSql, SqlResult, SyncSqlDriver } from "../ports.js";
import {
  layoutPath,
  type PoolFiles,
  poolLayoutFiles,
  poolName,
  writeVfsFile,
} from "./pool-layout-files.js";
import { type DirtyPages, installPageHook } from "./wasm-page-hook.js";
import { type WasmSqlite3, wasmSessionCapture } from "./wasm-session.js";
import { coalesceWrites } from "./wasm-write-coalescing.js";

/** Minimal slice of the @sqlite.org/sqlite-wasm `oo1.DB` API we rely on. */
export interface Oo1Db {
  prepare(sql: string): Oo1Stmt;
  exec(sql: string): unknown;
  changes(): number;
  close(): void;
}
interface Oo1Stmt {
  bind(values: unknown[]): Oo1Stmt;
  getColumnNames(): string[];
  columnCount: number;
  step(): boolean;
  get(target: unknown[]): unknown[];
  finalize(): void;
}

/**
 * SyncSqlDriver over the official SQLite WASM build (oo1 API). Synchronous,
 * so it satisfies `ctx.storage.sql`. Works in Node (in-memory, for tests) and
 * in browsers; persistence comes from the VFS behind the DB (see sahpoolOpener).
 */
/** Backup hooks: how to export an image of the DB and how to replace it (returns the reopened DB). */
export interface WasmImageHooks {
  image(db: Oo1Db): Uint8Array;
  restore(db: Oo1Db, image: Uint8Array): Oo1Db;
}

export class WasmSqliteDriver implements SyncSqlDriver {
  captureStart?: () => void;
  captureTake?: () => Uint8Array;
  captureDiscard?: () => void;
  applyChangeset?: (changeset: Uint8Array) => void;
  captureCoversRowidTables?: boolean;
  #db: Oo1Db;
  readonly #hooks?: WasmImageHooks;
  readonly #sqlite3?: WasmSqlite3;
  readonly #capi?: { sqlite3_get_autocommit(db: number): number };
  #pageHook?: ReturnType<typeof installPageHook>;
  readonly #pageHookOn: boolean;
  #recording = true;
  constructor(
    db: Oo1Db,
    hooks?: WasmImageHooks,
    sqlite3?: WasmSqlite3,
    /** SQLite's C API, for `inTransaction()` alone (when `sqlite3` is not given). */
    capi?: { sqlite3_get_autocommit(db: number): number },
    /**
     * `pageHook: false`: no page hook, for a database whose pages no log takes (the runtime's own
     * `__cellb/` databases), so that its written pages are not kept (statewalker/cellb.dev#184).
     */
    opts: { pageHook?: boolean } = {},
  ) {
    this.#db = db;
    this.#hooks = hooks;
    this.#sqlite3 = sqlite3;
    this.#capi = capi ?? sqlite3?.capi;
    this.#pageHookOn = opts.pageHook !== false;
    if (!this.#capi?.sqlite3_get_autocommit)
      (this as { inTransaction?: unknown }).inTransaction = undefined;
    this.#enableDqs();
    this.#hookPages();
    if (sqlite3?.capi?.sqlite3session_create) {
      // Transaction-log capture (session extension), following the current DB handle.
      Object.assign(
        this,
        wasmSessionCapture(sqlite3, () => (this.#db as unknown as { pointer: number }).pointer),
      );
    }
    if (!hooks) {
      // No image support for this driver: hide the optional port methods.
      (this as { image?: unknown }).image = undefined;
      (this as { restore?: unknown }).restore = undefined;
    }
  }
  image(): Uint8Array {
    return this.#hooks!.image(this.#db);
  }

  /**
   * As celld and workerd: a double-quoted name that is no column is a string literal (SQLite's
   * DQS misfeature, off in this build).
   */
  #enableDqs(): void {
    const capi = this.#sqlite3?.capi;
    if (!capi?.sqlite3_db_config) return;
    const db = (this.#db as unknown as { pointer: number }).pointer;
    capi.sqlite3_db_config(db, capi.SQLITE_DBCONFIG_DQS_DML, 1, 0);
    capi.sqlite3_db_config(db, capi.SQLITE_DBCONFIG_DQS_DDL, 1, 0);
  }

  /** Installs the page hook on the current main database file (see wasm-page-hook.ts). */
  #hookPages(): void {
    this.#pageHook = undefined;
    if (!this.#pageHookOn || !this.#sqlite3?.capi?.sqlite3_file_control) return;
    try {
      this.#pageHook = installPageHook(
        this.#sqlite3,
        (this.#db as unknown as { pointer: number }).pointer,
        () => this.#recording,
      );
    } catch {
      this.#pageHook = undefined;
    }
  }
  /** Pages written since the previous call — a committed transaction's changed pages. */
  takeDirtyPages(): DirtyPages | undefined {
    if (!this.#pageHook) return undefined;
    const pageSize = Number(this.exec("PRAGMA page_size", []).rows[0][0]);
    const pageCount = Number(this.exec("PRAGMA page_count", []).rows[0][0]);
    return this.#pageHook.take(pageSize, pageCount);
  }
  discardDirtyPages(): void {
    this.#pageHook?.discard();
  }
  /** Whether the page hook records writes (see SyncSqlDriver.recordPages). */
  recordPages(on: boolean): void {
    this.#recording = on;
    if (!on) this.#pageHook?.discard();
  }
  /**
   * WASM builds cannot load extensions at run time; an extension must be compiled into the
   * build (e.g. the `sqlite-vec-wasm-demo` package for "sqlite_vec"). This only checks it is.
   */
  loadExtension(name: string): void {
    const probe: Record<string, string> = { sqlite_vec: "SELECT vec_version()" };
    if (!probe[name]) throw new Error(`Unknown SQLite extension "${name}"`);
    try {
      this.exec(probe[name], []);
    } catch {
      throw new Error(`SQLite extension "${name}" is not compiled into this SQLite WASM build`);
    }
  }
  restore(image: Uint8Array): void {
    // celld's databases are in WAL mode (header bytes 18–19 = 2); the WASM VFSes (memdb,
    // opfs-sahpool) have no shared memory for WAL and refuse to open such a file. The pages
    // are the same in rollback-journal mode: switch the header to 1 (celld sets WAL again
    // when it opens the database).
    if (image.length > 19 && image[18] === 2 && image[19] === 2) {
      image = image.slice();
      image[18] = 1;
      image[19] = 1;
    }
    this.#db = this.#hooks!.restore(this.#db, image);
    this.#enableDqs();
    this.#hookPages(); // a new database file behind the connection
  }
  exec(sql: string, params: unknown[]): SqlResult {
    // One statement is prepared as written, its `;` included: SQLite's errors then read as
    // workerd's (`SELECT ;` is a syntax error at the `;`, not "incomplete input").
    const split = params.length === 0 ? splitSqlStatements(sql) : [sql];
    const statements = split.length === 1 ? [sql] : split;
    // Several statements: the result of the last one, with the rows written by all of them.
    let last: SqlResult = { columnNames: [], rows: [], rowsWritten: 0 };
    let written = 0;
    for (const text of statements) {
      last = this.#one(text, params);
      written += last.rowsWritten;
    }
    return { ...last, rowsWritten: written };
  }
  #one(sql: string, params: unknown[]): SqlResult {
    const st = this.#db.prepare(sql);
    try {
      if (params.length) st.bind(params.map(toSqlite));
      const columnNames = st.columnCount ? st.getColumnNames() : [];
      const rows: unknown[][] = [];
      while (st.step()) if (columnNames.length) rows.push(st.get([]).map(fromSqlite));
      return { columnNames, rows, rowsWritten: columnNames.length ? 0 : this.#db.changes() };
    } finally {
      st.finalize();
    }
  }
  inTransaction(): boolean {
    const pointer = (this.#db as unknown as { pointer: number }).pointer;
    return this.#capi!.sqlite3_get_autocommit(pointer) === 0;
  }
  /** As workerd: the pages in use (freelist pages left out), in bytes. */
  databaseSize(): number {
    const [used, size] = this.exec(
      "SELECT (SELECT * FROM pragma_page_count) - (SELECT * FROM pragma_freelist_count), (SELECT * FROM pragma_page_size)",
      [],
    ).rows[0] as [number, number];
    return Number(used) * Number(size);
  }
  close(): void {
    this.#db.close();
  }
}

function toSqlite(v: unknown): unknown {
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (typeof v === "boolean") return v ? 1 : 0;
  return v === undefined ? null : v;
}
function fromSqlite(v: unknown): unknown {
  // As workerd: an INTEGER is a double, rounded past 2^53 (no BigInt, no error).
  if (typeof v === "bigint") return Number(v);
  if (v instanceof Uint8Array) return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
  return v;
}

/** In-memory WASM databases (tests, ephemeral cells). `sqlite3` = await sqlite3InitModule(). */
/** Image hooks for an in-memory DB: `sqlite3_js_db_export` / `sqlite3_deserialize`. */
export function memoryImageHooks(sqlite3: any): WasmImageHooks {
  const { capi, wasm } = sqlite3;
  return {
    image: (db) => sqlite3.capi.sqlite3_js_db_export(db),
    restore(db, image) {
      const p = wasm.allocFromTypedArray(image);
      const rc = capi.sqlite3_deserialize(
        (db as any).pointer,
        "main",
        p,
        image.byteLength,
        image.byteLength,
        capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_RESIZEABLE,
      );
      if (rc) throw new Error(`sqlite3_deserialize failed: ${capi.sqlite3_js_rc_str?.(rc) ?? rc}`);
      return db;
    },
  };
}

/**
 * Sets up a new SQLite WASM connection for a cell. One worker holds many small cells, and SQLite
 * WASM's heap is capped at 2 GiB and never shrinks, so each connection's fixed memory decides how
 * many cells can be open at once:
 * - no lookaside: SQLite's per-connection allocator of small blocks, about 45 KiB each;
 * - 4 KiB pages for a database that is still empty (celld's page size: SQLite's native default;
 *   the WASM build's is 8 KiB). The page cache starts with a block of pages, so the page size
 *   sets most of a connection's memory. A database that already holds data keeps its page size.
 * Together they bring a connection with one small table from about 258 KiB to about 120 KiB.
 */
export function tuneCellConnection(sqlite3: unknown, db: Oo1Db): void {
  const capi = (sqlite3 as { capi?: Record<string, any> }).capi;
  const pointer = (db as unknown as { pointer?: number }).pointer;
  // Before the connection runs any statement: SQLite refuses (SQLITE_BUSY) while lookaside is used.
  if (capi?.sqlite3_db_config && pointer) {
    capi.sqlite3_db_config(pointer, capi.SQLITE_DBCONFIG_LOOKASIDE, 0, 0, 0);
  }
  db.exec("PRAGMA page_size=4096");
}

let memdbCounter = 0;
/** The runtime's own databases (alarm index, cron state): no log takes their pages. */
const ownDatabase = (cellKey: string) =>
  cellKey.startsWith("__cellb/") || isWorkerdAlarmIndex(cellKey);

export function wasmMemoryOpener(sqlite3: {
  oo1: { DB: new (path: string, mode?: string) => Oo1Db };
}): OpenCellSql {
  return (cellKey) => {
    // memdb (not ":memory:"): an in-memory database that IS a VFS file, so the page hook works.
    const db = new sqlite3.oo1.DB(`file:/cells-mem-${++memdbCounter}?vfs=memdb`, "c");
    tuneCellConnection(sqlite3, db);
    return new WasmSqliteDriver(db, memoryImageHooks(sqlite3), sqlite3 as never, undefined, {
      pageHook: !ownDatabase(cellKey),
    });
  };
}

/**
 * Pools of this worker being released, by name: paused once their growth settles, unless an
 * opener of the same pool wants it again first (`cancel`).
 */
const poolReleases = new Map<string, { cancel(): void }>();

/**
 * Browser persistence: one OPFS "SyncAccessHandle pool" database per cell.
 * Must run in a Dedicated Worker; needs neither COOP/COEP nor SharedArrayBuffer.
 * Not runnable in Node (installOpfsSAHPoolVfs is browser-only) — covered by the Playwright spec.
 */
export async function sahpoolOpener(
  sqlite3: {
    installOpfsSAHPoolVfs(opts: {
      name?: string;
      initialCapacity?: number;
      forceReinitIfPreviouslyFailed?: boolean;
      preserveOnInitFailure?: boolean;
    }): Promise<{
      OpfsSAHPoolDb: new (path: string) => Oo1Db;
      reserveMinimumCapacity(n: number): Promise<number>;
      addCapacity?(n: number): Promise<number>;
      getCapacity(): number;
      getFileCount(): number;
      getFileNames?(): string[];
      exportFile?(name: string): Uint8Array;
      importDb?(name: string, bytes: Uint8Array): unknown;
      unlink?(name: string): boolean;
      // Not in older SQLite WASM builds (sqlite-vec's): there `release()` does nothing.
      pauseVfs?(): unknown;
      isPaused?(): boolean;
      unpauseVfs?(): Promise<unknown>;
    }>;
  },
  opts: {
    name?: string;
    initialCapacity?: number;
    /** After this long (ms) a pending slot request no longer counts toward the pool's growth. */
    stallMs?: number;
    /**
     * The pool may be held by a worker that is ending: a failed open leaves its files as they are
     * (SQLite WASM would delete the pool) and may be tried again.
     */
    retryable?: boolean;
    /** Prefix of the pools where isolates keep facets (isolate/browser.ts's `storagePrefix`). */
    isolatePools?: string;
  } = {},
): Promise<
  OpenCellSql & {
    reserve(n: number): Promise<number>;
    /** Settles once the pool's files are given back (or the release was taken back). */
    release(): Promise<void>;
    /** A database of the pool by its path (`exportFiles()`' names), not a cell's. */
    openPath(path: string): SyncSqlDriver;
    exportFiles?(only?: (path: string) => boolean): [string, Uint8Array][];
    importFiles?(
      files: readonly [string, Uint8Array][],
      opts?: { overwrite?: boolean },
    ): Promise<string[]>;
  }
> {
  const name = opts.name ?? "cellb";
  const vfsName = name;
  // The same pool, released earlier in this worker and not paused yet: wanted again, it stays.
  poolReleases.get(name)?.cancel();
  poolReleases.delete(name);
  const pool = await sqlite3.installOpfsSAHPoolVfs({
    name,
    initialCapacity: opts.initialCapacity ?? 16,
    ...(opts.retryable ? { forceReinitIfPreviouslyFailed: true, preserveOnInitFailure: true } : {}),
  });
  // The same pool again in this worker (SQLite WASM keeps one per name), after a `release()`.
  // A pool paused while a slot was still being made holds that slot's handle, its VFS not
  // registered: SQLite WASM no longer counts it as paused, so it is paused again (its handles
  // let go) before it is taken back (#468).
  const find = (sqlite3 as { capi?: { sqlite3_vfs_find?(name: string): unknown } }).capi
    ?.sqlite3_vfs_find;
  if (pool.isPaused && !pool.isPaused() && find && !find(name)) pool.pauseVfs?.();
  if (pool.isPaused?.()) await pool.unpauseVfs?.();
  // Adjacent writes reach the pool's files as one write each: a call to an OPFS access handle
  // costs 0.4–1 ms in a private window or a test browser's context (wasm-write-coalescing.ts).
  const flushWrites = coalesceWrites(sqlite3 as never, name);
  // A full pool fails the open (`SAH pool is full`), and opening is synchronous while growing
  // the pool is not. Each new slot is an OPFS file with a sync access handle, made one at a time,
  // and once the worker is busy each one takes seconds (about 5 s with 32 Flue conversations in
  // one worker), so the pool grows ahead of need, in small steps:
  // - a cell about to open reserves room first (`room`, awaited by the runtime before the cell's
  //   first event): its database, its journal and a spare, and it waits until what was needed
  //   when it asked fits, one step of 16 slots at a time (not a doubling, nor later reservations);
  // - an open cell counts its journal until it has one (SQLite makes it at the cell's first
  //   write), so the pool grows while it still has room, not once the journals fill it;
  // - at each open (failed ones too: a cell can reopen without `room`), the pool grows in the
  //   background until two thirds of it are free: an unused slot costs a small file, a missing
  //   one a wait of seconds per slot, so it grows while the worker is still quiet.
  const SLOTS_PER_CELL = 3; // the database, its journal, and one spare
  const STEP = 16; // slots per growth step, made in parallel
  const AHEAD = 3; // the pool's size, in multiples of what it needs, kept by the background growth
  const STALL_MS = opts.stallMs ?? 30_000; // a slot request still pending then no longer counts
  const reserved = new Set<string>();
  const opened = new Map<string, { path: string }>(); // the open cells' databases
  // The placed namespaces' metadata.sqlite (workerd's layout), by pool name: the runtime opens
  // each at start, so they count, with their journals, until they are made.
  const metadataFiles = new Set<string>();
  // Slot requests under way, each tracked on its own: at most STEP slots are asked for at once,
  // and slots already asked for count toward what a waiter still needs. A waiter checks again
  // whenever a request settles, so it goes on as soon as the slots it needs are there. A request
  // whose OPFS handle never comes (seen in Chromium, with 32 Flue conversations in one worker)
  // stops counting after `stallMs` and costs its own slot only, not every cell waiting for room
  // (statewalker/cellb.dev#396). When requests fail or add nothing, the pool cannot grow: waiters
  // stop, and the open says why ("SAH pool is full").
  let inflight = 0; // slots asked for, not settled, not stalled
  let failures = 0; // requests that failed, added nothing, or stalled
  let waiters: (() => void)[] = [];
  const wake = () => {
    const w = waiters;
    waiters = [];
    for (const f of w) f();
  };
  const nextSettled = () => new Promise<void>((r) => waiters.push(r));
  /** Slot requests not settled yet, stalled ones included: a release waits for them. */
  const unsettled = new Set<Promise<unknown>>();
  let released = false;
  let releasing: Promise<void> | undefined;
  /** Tracks a request for `n` slots: counted until it settles, or until it stalls. */
  const track = (n: number, request: Promise<unknown>) => {
    const settled = request.then(
      () => {},
      () => {},
    );
    unsettled.add(settled);
    void settled.then(() => unsettled.delete(settled));
    const before = pool.getCapacity();
    let counted = true;
    inflight += n;
    const uncount = () => {
      if (!counted) return false;
      counted = false;
      inflight -= n;
      return true;
    };
    // A request still pending after STALL_MS counts as a failed one (it may still bring its slot).
    const stalled = setTimeout(() => {
      if (!uncount()) return;
      failures++;
      wake();
    }, STALL_MS);
    request
      .then(
        () => {
          if (pool.getCapacity() <= before) failures++;
        },
        () => {
          failures++;
        },
      )
      .finally(() => {
        clearTimeout(stalled);
        uncount();
        wake();
      });
  };
  /**
   * Asks for the slots `target` still needs beyond the capacity and the slots asked for, at most
   * STEP under way. SQLite makes a pool's new slots one after another, two awaited OPFS calls
   * each, and in a busy worker each await waits seconds for the event loop: the slots are asked
   * for in parallel instead, one `addCapacity(1)` each, so a step costs about one slot's wait.
   * Older builds have only `reserveMinimumCapacity`: one request at a time.
   */
  const step = (target: number): void => {
    if (released) return;
    const n = Math.min(target - pool.getCapacity() - inflight, STEP - inflight);
    if (n <= 0) return;
    if (!pool.addCapacity) {
      if (inflight === 0) track(n, pool.reserveMinimumCapacity(pool.getCapacity() + n));
      return;
    }
    for (let i = 0; i < n; i++) track(1, pool.addCapacity(1));
  };
  const needed = () => {
    // Journals and namespace metadata not made yet. Without the pool's file names (older
    // SQLite WASM builds) none is counted, as before: the files that exist are.
    let toCome = 0;
    if (pool.getFileNames) {
      const files = new Set(pool.getFileNames());
      for (const { path } of opened.values()) if (!files.has(`${path}-journal`)) toCome++;
      for (const path of metadataFiles) {
        if (!files.has(path)) toCome++;
        if (!files.has(`${path}-journal`)) toCome++;
      }
    }
    return pool.getFileCount() + toCome + SLOTS_PER_CELL * reserved.size;
  };
  /**
   * Grows until `target()` fits. After a request fails, adds nothing or stalls, it asks for more
   * only once a slot has come since: one failure among requests that bring slots is not a pool
   * that cannot grow. When the requests under way settle and none brought a slot, it stops (the
   * open then says why, "SAH pool is full").
   */
  const growTo = async (target: () => number): Promise<void> => {
    let seen = failures;
    let capacityAtFailure: number | undefined;
    while (target() > pool.getCapacity()) {
      if (failures !== seen) {
        seen = failures;
        capacityAtFailure = pool.getCapacity();
      }
      if (capacityAtFailure === undefined || pool.getCapacity() > capacityAtFailure) {
        capacityAtFailure = undefined;
        step(target());
      }
      if (inflight === 0) return; // nothing under way: no request can help
      await nextSettled();
    }
  };
  const room = (cellKey: string): Promise<void> | undefined => {
    reserved.add(cellKey);
    const target = needed();
    if (target <= pool.getCapacity()) return undefined;
    return growTo(() => target);
  };
  let ahead: Promise<void> | undefined;
  const keepRoom = () => {
    if (ahead || pool.getCapacity() >= AHEAD * needed()) return;
    ahead = growTo(() => AHEAD * needed())
      .catch(() => {})
      .finally(() => {
        ahead = undefined;
      });
  };
  // The rollback journal stays in the pool between transactions (PERSIST): DELETE gives its pool
  // slot back and takes it again on every commit, which costs a header write each time. The
  // database file is the same in both modes (only WAL marks it).
  // EXCLUSIVE locking: a cell's database has one connection, in the worker that holds the pool,
  // so SQLite may keep its page cache across transactions instead of reading the file's size and
  // header back at each one; on OPFS those are synchronous calls, and they took most of a read's
  // time (about 16× fewer reads/s, statewalker/cellb.dev#290). The pool's VFS takes no locks.
  const openDb = (path: string) => {
    const db = new pool.OpfsSAHPoolDb(path);
    tuneCellConnection(sqlite3, db);
    db.exec("PRAGMA journal_mode=PERSIST; PRAGMA locking_mode=EXCLUSIVE");
    return db;
  };
  // workerd's layout (workerd's format), for the namespaces the runtime places, as on Node: the
  // pool's file names are the data directory's paths (`/<uniqueKey>/<id>.sqlite`).
  const layout =
    pool.getFileNames && pool.exportFile && pool.importDb && pool.unlink
      ? new DataDirLayout(poolLayoutFiles(sqlite3 as never, name, pool as PoolFiles))
      : undefined;
  // Objects of workerd serve's bundled services: at workerd serve's paths, as on Node.
  const pathOf = (cellKey: string, create = true) => {
    const placed = layout?.databasePath(cellKey, { create });
    if (placed) return poolName(placed);
    const statePath = workerdStatePath(cellKey);
    return statePath ? `/${statePath}` : `/${cellKey.replace(/[^\w.-]/g, "_")}.sqlite`;
  };
  /** A database of the pool by its path, not a cell's (an alarm index, a moved database). */
  const openFile = (path: string) =>
    new WasmSqliteDriver(openDb(poolName(path)), undefined, sqlite3 as never, undefined, {
      pageHook: false,
    });
  const open: OpenCellSql = (cellKey) => {
    const path = pathOf(cellKey);
    reserved.delete(cellKey);
    // Counted from now on, with its journal until it has one; no longer once it is closed.
    const entry = { path };
    opened.set(cellKey, entry);
    keepRoom();
    let driver: WasmSqliteDriver;
    try {
      driver = new WasmSqliteDriver(
        openDb(path),
        {
          image: (db) => (sqlite3 as any).capi.sqlite3_js_db_export(db),
          // Replace the file inside the pool, then reopen it.
          restore(db, image) {
            db.close();
            (pool as any).importDb(path, image);
            return openDb(path);
          },
        },
        sqlite3 as never,
        undefined,
        { pageHook: !ownDatabase(cellKey) },
      );
    } catch (err) {
      if (opened.get(cellKey) === entry) opened.delete(cellKey);
      throw err;
    }
    const close = driver.close.bind(driver);
    driver.close = () => {
      // Only this driver's entry: the cell may have been opened again since.
      if (opened.get(cellKey) === entry) opened.delete(cellKey);
      close();
    };
    return driver;
  };
  return Object.assign(open, {
    room,
    openPath: openFile,
    has: (cellKey: string) => (pool.getFileNames?.() ?? []).includes(pathOf(cellKey, false)),
    // What the pool holds already, for the format of a runtime that names none.
    ...(pool.getFileNames
      ? {
          storedData: (scriptName: string): StoredData => ({
            name: `OPFS pool "${name}"`,
            format: storedFormatOf((pool.getFileNames?.() ?? []).map(layoutPath), scriptName),
          }),
        }
      : {}),
    removeOwn: (cellKey: string) => {
      if (!cellKey.startsWith("__cellb/") || !pool.unlink) return;
      flushWrites?.();
      const path = pathOf(cellKey, false);
      for (const n of pool.getFileNames?.() ?? [])
        if (n === path || n === `${path}-journal`) pool.unlink(n);
    },
    ...(layout
      ? {
          /**
           * workerd's layout for namespace `uniqueKey` (statewalker/cellb.dev#274), as on Node:
           * the cells CellB kept under its earlier flat names (and `formerStorages`') move in, its
           * alarms into the namespace's metadata.sqlite, its class record goes.
           */
          namespace: function namespace(
            storage: string,
            uniqueKey: string,
            o: {
              dir?: string;
              formerStorages?: readonly string[];
              formerKey?: FormerKey;
              adopt?: boolean;
              cluster?: boolean;
              service?: boolean;
            } = {},
          ) {
            if (!o.dir && !isPathComponent(uniqueKey)) return false;
            // Under its earlier key first: what is older than that goes there, then all moves.
            const formerKey = o.adopt ? undefined : o.formerKey;
            const former = formerKey && heldUnder(layout, storage, formerKey.key);
            if (former) namespace(storage, formerKey.key, { ...o, formerKey: undefined });
            if (!layout.place(storage, uniqueKey, o.dir, { cluster: o.cluster })) return false;
            if (o.adopt) return true;
            const metadata = layout.metadataPath(storage);
            if (metadata) metadataFiles.add(poolName(metadata));
            flushWrites?.();
            const storages = [storage, ...(o.formerStorages ?? [])];
            const moved = moveLegacyDatabases(layout, storage, storages);
            // A service's namespace, placed in either format: the project's alarm index and
            // class record stay (live in celld's format; the project's namespaces retire them).
            if (o.service) return true;
            const metadataOf = () =>
              openAlarmTable(openFile(layout.metadataPath(storage) as string), { wal: false });
            moveLegacyAlarms(layout, storage, moved, openFile, metadataOf, storages);
            if (former)
              moveFromFormerKey(layout, storage, uniqueKey, formerKey, openFile, metadataOf);
            removeLegacyRecord(layout.files);
            return true;
          },
          openNamespaceMetadata(storage: string) {
            const path = layout.metadataPath(storage);
            // The pool has no shared memory: a rollback journal, as its cells'.
            return path ? openAlarmTable(openFile(path), { wal: false }) : undefined;
          },
          /** Room for the placed namespaces' metadata.sqlite, which the runtime opens next. */
          metadataRoom() {
            const target = needed();
            if (target <= pool.getCapacity()) return undefined;
            return growTo(() => target);
          },
          objectFiles: (() => {
            const files = layout.objectFiles(openFile);
            const isolatePoolBase = opts.isolatePools
              ?.replace(/-ISO$/, "")
              .replace(/[^\w.-]/g, "_");
            return {
              read: (storage: string, id: string) => {
                flushWrites?.();
                return files.read(storage, id);
              },
              write: (
                storage: string,
                id: string,
                given: readonly [name: string, bytes: Uint8Array][],
              ) => {
                flushWrites?.();
                files.write(storage, id, given);
              },
              /** Each file with its journal. */
              room: (n: number) => growTo(() => needed() + 2 * n),
              async incomplete(storage: string, id: string) {
                if (!opts.isolatePools) return undefined;
                const pools = new Set<string>();
                const root = await navigator.storage.getDirectory();
                for await (const entry of (
                  root as unknown as { keys(): AsyncIterable<string> }
                ).keys())
                  if (isIsolatePoolOf(isolatePoolBase as string, entry)) pools.add(entry);
                if (!pools.size) return undefined;
                const poolOf = (facet: string) =>
                  `.${facetPoolName(opts.isolatePools as string, facetDigest(facet))}`;
                for (const facet of layout.numberedFacets(`${storage}/${id}`))
                  if (pools.has(poolOf(facet)))
                    return `${facet} keeps its data in the Dedicated Worker of its loaded Worker, which cannot move yet`;
                // The pools of the other objects' facets. One that is nobody's was made before
                // facets were numbered here, or before each had a pool: it may be this object's.
                for (const path of pool.getFileNames?.() ?? []) {
                  const owner = layout.ownerOfIndex(layoutPath(path));
                  if (owner)
                    for (const facet of layout.numberedFacets(owner)) pools.delete(poolOf(facet));
                }
                const [unknown] = pools;
                if (!unknown) return undefined;
                // A pool per loaded id is copied from and never removed: a call does not settle it.
                const remedy = unknown.includes("-ISO-facet.")
                  ? "call the objects that run loaded code once, or remove the pool if its data is not needed"
                  : "call every object that runs loaded code once, which copies its data, then remove the pool";
                return `the OPFS pool "${unknown}" holds data of loaded code from an earlier version of CellB, and may be ${storage}/${id}'s: ${remedy}`;
              },
            };
          })(),
          isolatedFacet(cellKey: string, moved: boolean) {
            const path = layout.databasePath(cellKey); // numbered from now on
            if (moved && path && layout.files.exists(path))
              throw new Error(
                `${cellKey} came here by a move, with data its loaded Worker cannot read from a Dedicated Worker of its own: run loaded code in the host's realm (\`isolateScript: false\` of loadProject, or \`isolates\`)`,
              );
          },
          deleteFacet(cellKey: string) {
            const remove = layout.facetDeleter(cellKey);
            return (
              remove &&
              (() => {
                flushWrites?.();
                remove();
              })
            );
          },
        }
      : {}),
    reserve: (n: number) => pool.reserveMinimumCapacity(n),
    /**
     * Gives the pool's OPFS files back once every database is closed, so that another worker
     * (another tab's) can open the pool at once instead of when this worker is gone.
     */
    release: () => {
      if (releasing) return releasing;
      released = true;
      // SQLite WASM counts a pool as paused when it holds no access handles: paused while a
      // slot is still being made, the late slot's handle would leave the pool unregistered yet
      // not paused, and the next opener of it in this worker would fail ("no such vfs", #468).
      // So the pool grows no more, and is paused once its slot requests settle (a request that
      // never does is waited for `stallMs` at most), unless an opener of it takes it back first.
      let cancelled = false;
      const release = {
        cancel: () => {
          cancelled = true;
        },
      };
      poolReleases.set(name, release);
      releasing = (async () => {
        if (unsettled.size) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            Promise.all(unsettled),
            new Promise((r) => {
              timer = setTimeout(r, STALL_MS);
            }),
          ]);
          clearTimeout(timer);
        }
        if (poolReleases.get(name) === release) poolReleases.delete(name);
        if (cancelled) return;
        try {
          pool.pauseVfs?.();
        } catch (e) {
          console.warn(`cellb: OPFS pool ${name} not released: ${(e as Error)?.message ?? e}`);
        }
      })();
      return releasing;
    },
    /**
     * Every cell database in the pool, as `[path, bytes]` by path: the path `nodeSqliteOpener(dir)`
     * gives the same cell (workerd's layout in workerd's format, `<uniqueKey>/<id>.sqlite` with
     * the facets' `<id>.<n>.sqlite` and `<id>.facets`; `<cell key with [^\w.-] as _>.sqlite` in
     * celld's): what a deployment needs to start from this browser's data. Journals are left out; a database with a transaction under way
     * is read as of its last commit only if the transaction is still in its journal (call it
     * between events). `only` picks among them by path.
     */
    exportFiles:
      pool.getFileNames && pool.exportFile
        ? (only: (path: string) => boolean = () => true) => {
            flushWrites?.();
            return (pool.getFileNames?.() ?? [])
              .filter((name) => name.endsWith(".sqlite") || name.endsWith(".facets"))
              .filter((name) => only(layoutPath(name)))
              .map((name): [string, Uint8Array] => [
                layoutPath(name),
                pool.exportFile?.(name) as Uint8Array,
              ])
              .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
          }
        : undefined,
    /**
     * Writes exported cell databases into the pool (#199): `exportFiles()`' names, or a Node data
     * directory's `*.sqlite` files. Only before any cell of the pool opens. Refuses a pool that
     * holds databases unless `overwrite`, which deletes them (and their journals) first: a stale
     * journal beside an imported database would be rolled back into it. Returns the names written.
     */
    importFiles:
      pool.getFileNames && pool.importDb && pool.unlink
        ? async (files: readonly [string, Uint8Array][], { overwrite = false } = {}) => {
            if (opened.size > 0)
              throw new Error(
                "the pool's cells are open: import before the project's first request",
              );
            // Everything checked before anything is deleted or written: the names, each file a
            // database (SQLite's header, as importDb checks it), and room for all of them.
            const header = "SQLite format 3\0";
            const names = files.map(([name, bytes]) => {
              // workerd serve's services keep theirs in directories (`kv/KVNamespace/<id>.sqlite`).
              const segments = name.split("/");
              // A namespace's directory is its unique key (`layout-Gone~1`).
              if (
                !/\.(sqlite|facets)$/.test(name) ||
                segments.some((g) => !/^[\w~-][\w.~-]*$/.test(g))
              )
                throw new Error(`"${name}" is not a cell's database (<name>.sqlite)`);
              if (name.endsWith(".facets")) {
                // workerd's facet tree index: its magic number, then its entries.
                if (FACET_INDEX_MAGIC.some((b, k) => bytes[k] !== b))
                  throw new Error(`"${name}" is not a facet tree index`);
                return name;
              }
              if (
                bytes.byteLength % 512 !== 0 ||
                header.split("").some((c, k) => bytes[k] !== c.charCodeAt(0))
              )
                throw new Error(`"${name}" is not an SQLite database`);
              return name;
            });
            if (new Set(names).size !== names.length) throw new Error("a database is given twice");
            const held = (pool.getFileNames?.() ?? []).filter((n) =>
              /\.(sqlite(-journal)?|facets)$/.test(n),
            );
            if (held.some((n) => n.endsWith(".sqlite")) && !overwrite)
              throw new Error(
                "the pool already holds cells: pass { overwrite: true } to replace them",
              );
            // The held files go before the new ones come: room for every new one, journals ahead.
            const after = pool.getFileCount() - held.length + names.length;
            if (after + SLOTS_PER_CELL > pool.getCapacity())
              await pool.reserveMinimumCapacity(after + SLOTS_PER_CELL * 4);
            if (after > pool.getCapacity())
              throw new Error(`the pool has room for ${pool.getCapacity()} files, not ${after}`);
            flushWrites?.();
            for (const n of held) pool.unlink?.(n);
            for (const [name, bytes] of files)
              if (name.endsWith(".facets"))
                writeVfsFile(sqlite3 as never, vfsName, poolName(name), bytes);
              else pool.importDb?.(poolName(name), bytes);
            return names;
          }
        : undefined,
  });
}
