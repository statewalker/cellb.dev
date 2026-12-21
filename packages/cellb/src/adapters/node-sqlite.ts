import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync as DatabaseSyncT } from "node:sqlite";

import { splitSqlStatements } from "../core/sql-split.js";
import { isWorkerdAlarmIndex, workerdStatePath } from "../core/workerd-state.js";
import type { OpenCellSql, SqlResult, SyncSqlDriver } from "../ports.js";
import { nodeSqliteBytes, requireNodeSqlite } from "./node-sqlite-module.js";
import {
  isPathComponent,
  moveLegacyDatabases,
  openAlarmTable,
  removeDatabase,
  WorkerdDataLayout,
} from "./workerd-data-dir.js";

const { DatabaseSync } = requireNodeSqlite();

const requireCjs = createRequire(import.meta.url);
const KNOWN_EXTENSIONS: Record<string, () => string> = {
  sqlite_vec: () => (requireCjs("sqlite-vec") as { getLoadablePath(): string }).getLoadablePath(),
};

/** Server-side SyncSqlDriver over node:sqlite (Node >= 22.13). */
export class NodeSqliteDriver implements SyncSqlDriver {
  #db: DatabaseSyncT;
  #path: string;
  readonly #exclusive: boolean;
  readonly #pageCapture: boolean;
  /** A file of its own that close() removes (a cell "in memory" that needs a WAL). */
  readonly #temporary: boolean;
  readonly #durability: "full" | "normal";
  constructor(
    path = ":memory:",
    opts: {
      exclusive?: boolean;
      pageCapture?: boolean;
      temporary?: boolean;
      durability?: "full" | "normal";
    } = {},
  ) {
    this.#path = path;
    this.#temporary = !!opts.temporary && path !== ":memory:";
    this.#exclusive = !!opts.exclusive;
    this.#pageCapture = !!opts.pageCapture && path !== ":memory:";
    // A captured cell is kept by its storage (the bucket): the local file's syncs add nothing.
    this.#durability = opts.durability ?? "full";
    this.#db = this.#connect();
    this.#walSetup();
  }

  /** Extensions loaded so far, by name: a new connection (restore()) loads them again. */
  #extensions: string[] = [];
  /** The directory restore() made for an in-memory database's file. */
  #restoredDir: string | undefined;

  /** A connection to `#path`, set up as every connection of this driver is. */
  #connect(): DatabaseSyncT {
    // As celld and workerd: a double-quoted name that is no column is a string literal.
    const db = new DatabaseSync(this.#path, {
      allowExtension: true,
      enableDoubleQuotedStringLiterals: true,
    });
    db.enableLoadExtension(false); // only loadExtension() below may load, by name
    this.#statements = new Map(); // a new connection prepares its own
    // A file's journal: WAL, one sync per commit with "full" (workerd's guarantee), none but the
    // checkpoints' with "normal". SQLite's default rollback journal costs about four fsyncs a
    // commit on the event loop, so writes did not grow with clients (statewalker/cellb.dev#290).
    // Page capture sets its own WAL (#walSetup).
    if (this.#path !== ":memory:" && !this.#pageCapture)
      db.exec(
        `PRAGMA journal_mode = WAL; PRAGMA synchronous = ${this.#durability === "normal" ? "NORMAL" : "FULL"};`,
      );
    // EXCLUSIVE locking: the first write takes an OS lock on the file that is
    // kept until close (or process death) — a second process can neither read
    // nor write the cell. Storage-level fencing on one host, no lease needed.
    if (this.#exclusive) db.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA busy_timeout = 0;");
    try {
      for (const name of this.#extensions) this.#load(db, name);
    } catch (e) {
      db.close(); // not left open behind the error
      throw e;
    }
    return db;
  }

  // ---- page capture through the WAL (what the WASM driver does with its xWrite hook) ----
  // In WAL mode every commit appends its changed pages to `<db>-wal` as frames (24-byte frame
  // header + page; a commit frame carries the database size in pages). Reading the frames
  // appended since the last read gives exactly the committed transaction's pages, O(changed),
  // instead of reading the whole file. Automatic checkpoints are off; take() checkpoints
  // (TRUNCATE) itself once the WAL grows, and restarts from its start.
  #walOffset = 0;
  /** Whether anyone reads the captured pages; until then exec() keeps the WAL bounded itself. */
  #taken = false;
  #writes = 0;
  #walSetup(): void {
    if (!this.#pageCapture) return;
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    // A temporary file is only the WAL's carrier (the bucket keeps the cell): no fsync at all. A
    // kept one syncs every commit ("full", the default): with a log but no ownership
    // (filesApiLtxLog) a non-empty local file is the primary copy, kept at a restart. "normal"
    // (checkpoints only) is for a fleet node, whose bucket replaces the file when it takes a cell.
    this.#db.exec(
      `PRAGMA synchronous = ${this.#temporary ? "OFF" : this.#durability === "normal" ? "NORMAL" : "FULL"}`,
    );
    this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    this.#walOffset = 0;
  }
  /** The pages of the transactions committed since the previous call (WAL frames). */
  takeDirtyPages():
    | { pageSize: number; pageCount: number; pages: Map<number, Uint8Array> }
    | undefined {
    if (!this.#pageCapture) return undefined;
    this.#taken = true;
    const walPath = `${this.#path}-wal`;
    let fd: number;
    try {
      fd = openSync(walPath, "r");
    } catch {
      return undefined;
    }
    try {
      const size = fstatSync(fd).size;
      if (size < 32) return undefined;
      const header = Buffer.alloc(32);
      readSync(fd, header, 0, 32, 0);
      const pageSize = header.readUInt32BE(8) === 1 ? 65536 : header.readUInt32BE(8);
      const [salt1, salt2] = [header.readUInt32BE(16), header.readUInt32BE(20)];
      const frameSize = 24 + pageSize;
      let offset = Math.max(32, this.#walOffset);
      const pending = new Map<number, Uint8Array>();
      const pages = new Map<number, Uint8Array>();
      let pageCount = 0;
      let committedTo = offset;
      const frame = Buffer.alloc(frameSize);
      while (offset + frameSize <= size) {
        readSync(fd, frame, 0, frameSize, offset);
        if (frame.readUInt32BE(8) !== salt1 || frame.readUInt32BE(12) !== salt2) break; // stale frames
        pending.set(frame.readUInt32BE(0), new Uint8Array(frame.subarray(24)));
        offset += frameSize;
        const commit = frame.readUInt32BE(4);
        if (commit) {
          for (const [p, d] of pending) pages.set(p, d);
          pending.clear();
          pageCount = commit;
          committedTo = offset;
        }
      }
      this.#walOffset = committedTo;
      if (!pageCount)
        return {
          pageSize,
          pageCount: Number(this.exec("PRAGMA page_count", []).rows[0][0]),
          pages,
        };
      for (const p of [...pages.keys()]) if (p > pageCount) pages.delete(p);
      // keep the WAL bounded: fold it into the database and start over
      if (committedTo > 4 * 1024 * 1024) {
        this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        this.#walOffset = 0;
      }
      return { pageSize, pageCount, pages };
    } finally {
      closeSync(fd);
    }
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
    if (this.#pageCapture && !this.#taken && ++this.#writes % 64 === 0) this.#boundWal();
    return { ...last, rowsWritten: written };
  }
  /**
   * Statements prepared on this connection, by text, reused: preparing on every call took about a
   * sixth of a read's CPU (statewalker/cellb.dev#290). SQLite prepares one again by itself when the
   * schema changed. At most STATEMENTS, the least recently used dropped first.
   */
  #statements = new Map<string, ReturnType<DatabaseSyncT["prepare"]>>();
  #prepare(sql: string) {
    let stmt = this.#statements.get(sql);
    if (stmt) {
      this.#statements.delete(sql); // most recently used last
    } else {
      stmt = this.#db.prepare(sql);
      if (this.#statements.size >= STATEMENTS) {
        const oldest = this.#statements.keys().next().value as string;
        this.#statements.delete(oldest);
      }
    }
    this.#statements.set(sql, stmt);
    return stmt;
  }
  #one(sql: string, params: unknown[]): SqlResult {
    // A cached statement reports the columns it was prepared with until SQLite recompiles it on
    // its next step, so a schema change through this connection (a cell's only one) drops them.
    if (SCHEMA_CHANGE.test(sql)) this.#statements.clear();
    const stmt = this.#prepare(sql);
    const columnNames = stmt.columns().map((c) => c.name);
    const args = params.map(toSqlite) as any[];
    if (columnNames.length === 0) {
      const r = stmt.run(...args);
      return { columnNames, rows: [], rowsWritten: Number(r.changes) };
    }
    stmt.setReturnArrays(true);
    stmt.setReadBigInts(true); // node:sqlite throws past 2^53 otherwise; fromSqlite rounds
    const rows = (stmt.all(...args) as unknown as unknown[][]).map((row) => row.map(fromSqlite));
    return { columnNames, rows, rowsWritten: 0 };
  }
  /**
   * A database whose pages nobody takes (the runtime's own tables, a storage that logs no pages)
   * has no one to checkpoint its WAL (automatic checkpoints are off): past 4 MiB, fold it in.
   */
  #boundWal(): void {
    if (this.inTransaction()) return;
    try {
      if (statSync(`${this.#path}-wal`).size <= 4 * 1024 * 1024) return;
    } catch {
      return;
    }
    this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    this.#walOffset = 0;
  }
  inTransaction(): boolean {
    return (this.#db as unknown as { isTransaction: boolean }).isTransaction;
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
    if (this.#restoredDir) {
      rmSync(this.#restoredDir, { recursive: true, force: true });
      temporaryDirs.delete(this.#restoredDir);
      this.#restoredDir = undefined;
    }
    if (!this.#temporary) return;
    for (const suffix of ["", "-wal", "-shm", "-journal"])
      rmSync(this.#path + suffix, { force: true });
    try {
      rmdirSync(dirname(this.#path)); // the opener's directory, once its last cell is closed
      temporaryDirs.delete(dirname(this.#path));
    } catch {}
  }

  // ---- change capture (session extension) for transaction logs -------------------------
  #session: { changeset(): Uint8Array; close(): void } | undefined;
  /** node:sqlite exposes no ROWID session option: PK-less tables are logged as statements. */
  readonly captureCoversRowidTables = false;
  captureStart(): void {
    this.#session?.close();
    this.#session = (
      this.#db as unknown as { createSession(): { changeset(): Uint8Array; close(): void } }
    ).createSession();
  }
  captureTake(): Uint8Array {
    const s = this.#session;
    this.#session = undefined;
    if (!s) return new Uint8Array();
    try {
      return s.changeset();
    } finally {
      s.close();
    }
  }
  captureDiscard(): void {
    this.#session?.close();
    this.#session = undefined;
  }
  applyChangeset(changeset: Uint8Array): void {
    if (!changeset.byteLength) return;
    const SQLITE_CHANGESET_REPLACE = 1;
    (this.#db as unknown as { applyChangeset(c: Uint8Array, o: unknown): boolean }).applyChangeset(
      changeset,
      {
        onConflict: () => SQLITE_CHANGESET_REPLACE,
      },
    );
  }

  /** Known extensions only: "sqlite_vec" → the sqlite-vec npm package's loadable library. */
  loadExtension(name: string): void {
    this.#load(this.#db, name);
    if (!this.#extensions.includes(name)) this.#extensions.push(name);
  }
  #load(db: DatabaseSyncT, name: string): void {
    const path = KNOWN_EXTENSIONS[name]?.();
    if (!path) throw new Error(`Unknown SQLite extension "${name}"`);
    db.enableLoadExtension(true);
    try {
      db.loadExtension(path);
    } finally {
      db.enableLoadExtension(false);
    }
  }

  /**
   * The database file as SQLite wrote it (page for page), for page-level logs; an in-memory
   * database falls back to image(). Valid between transactions (rollback journal mode).
   */
  pageImage(): Uint8Array {
    if (this.#path === ":memory:") return this.image();
    // A database restored from celld's files is in WAL mode (litestream needs it): its last
    // commits are in the -wal file until a checkpoint moves them into the main file.
    const mode = String(this.#db.prepare("PRAGMA journal_mode").get()?.journal_mode ?? "");
    if (mode.toLowerCase() === "wal") {
      this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      this.#walOffset = 0; // the WAL starts over
    }
    return new Uint8Array(readFileSync(this.#path));
  }

  /** `VACUUM INTO` a temp file: a consistent, compact image (no open transaction allowed). */
  image(): Uint8Array {
    const tmp = join(mkdtempSync(join(tmpdir(), "cell-snap-")), "db.sqlite");
    try {
      this.#db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      return new Uint8Array(readFileSync(tmp));
    } finally {
      rmSync(dirname(tmp), { recursive: true, force: true });
    }
  }

  /** Replaces the database file with `image` and reopens it (an in-memory DB becomes file-backed). */
  restore(image: Uint8Array): void {
    this.#db.close();
    if (this.#path === ":memory:") {
      // A directory of its own, removed with the driver (close() or process exit).
      this.#restoredDir = mkdtempSync(join(tmpdir(), "cell-mem-"));
      removeAtExit(this.#restoredDir);
      this.#path = join(this.#restoredDir, "db.sqlite");
    }
    for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(this.#path + suffix, { force: true });
    writeFileSync(this.#path, image);
    this.#db = this.#connect(); // with the extensions loaded before
    this.#walSetup(); // a new file: a new WAL
  }
}

/** Prepared statements a connection keeps. */
const STATEMENTS = 256;
/** A statement that changes the schema (leading comments and whitespace skipped). */
const SCHEMA_CHANGE = /^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*(?:CREATE|ALTER|DROP|ROLLBACK)\b/i;

function toSqlite(v: unknown): unknown {
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return nodeSqliteBytes(v);
  if (typeof v === "boolean") return v ? 1 : 0;
  return v === undefined ? null : v;
}
/** Workers return BLOBs as ArrayBuffer. */
function fromSqlite(v: unknown): unknown {
  // As workerd: an INTEGER is a double, rounded past 2^53 (no BigInt, no error).
  if (typeof v === "bigint") return Number(v);
  if (v instanceof Uint8Array) return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
  return v;
}

/** Temporary cell directories still present: removed if the process exits without closing them. */
const temporaryDirs = new Set<string>();
let exitHook = false;
function removeAtExit(dir: string): void {
  temporaryDirs.add(dir);
  if (exitHook) return;
  exitHook = true;
  process.once("exit", () => {
    for (const d of temporaryDirs) rmSync(d, { recursive: true, force: true });
  });
}

/**
 * One file per cell in `dir`; without `dir`, each cell in memory.
 *
 * `pageCapture`: WAL mode, and each commit's changed pages read from the WAL (takeDirtyPages),
 * so LTX logs (a celld bucket) cost O(changed pages) on Node as with SQLite WASM, instead of an
 * image of the whole database (VACUUM INTO) and a page-by-page diff per commit. A WAL needs a
 * file: without `dir`, each cell opened gets a temporary file (in a `cellb-cells-…` directory
 * under the OS temp directory), removed when the cell closes, so it still starts empty each
 * time as in memory (a bucket restores it).
 */
export function nodeSqliteOpener(
  dir?: string,
  opts: {
    exclusive?: boolean;
    pageCapture?: boolean;
    /**
     * How a cell's file syncs, in WAL: `"full"` (the default) syncs every commit, as workerd;
     * `"normal"` syncs at checkpoints only: a process crash loses nothing, a power loss or an OS
     * crash may lose the last commits. About 5× the writes of "full" on one thread. Fleet nodes
     * (celld's and workerd's formats) use "normal": their bucket replaces the file at a takeover.
     */
    durability?: "full" | "normal";
  } = {},
): OpenCellSql {
  let temp: string | undefined;
  let opened = 0;
  // workerd's layout, for the namespaces the runtime places (workerd's format).
  const layout = dir ? new WorkerdDataLayout(dir) : undefined;
  const open = (cellKey: string) => {
    const name = cellKey.replace(/[^\w.-]/g, "_");
    // The runtime's own databases (alarms index, cron state) log no pages: never captured, nor
    // are workerd's alarm indexes.
    const capture =
      !!opts.pageCapture && !cellKey.startsWith("__cellb/") && !isWorkerdAlarmIndex(cellKey);
    const o = { ...opts, pageCapture: capture };
    const placed = layout?.databasePath(cellKey);
    if (placed) return new NodeSqliteDriver(placed, o);
    // Objects of workerd serve's bundled services not placed by the runtime: where workerd
    // serve keeps them.
    const statePath = workerdStatePath(cellKey);
    if (dir && statePath) {
      const file = join(dir, statePath);
      mkdirSync(dirname(file), { recursive: true });
      return new NodeSqliteDriver(file, o);
    }
    if (dir) return new NodeSqliteDriver(`${dir}/${name}.sqlite`, o);
    if (!capture) return new NodeSqliteDriver(":memory:", o);
    if (!temp || !existsSync(temp)) {
      temp = mkdtempSync(join(tmpdir(), "cellb-cells-"));
      removeAtExit(temp);
    }
    // A file per opening: a cell reopened while its previous database is still closing gets
    // a fresh one, as in memory.
    return new NodeSqliteDriver(join(temp, `${name}-${++opened}.sqlite`), {
      ...o,
      temporary: true,
    });
  };
  return Object.assign(open, {
    ...(layout
      ? {
          namespace(
            storage: string,
            uniqueKey: string,
            o: { dir?: string; formerStorages?: readonly string[]; adopt?: boolean } = {},
          ) {
            if (!o.dir && !isPathComponent(uniqueKey)) return false;
            if (!layout.place(storage, uniqueKey, o.dir)) return false;
            // Placed where another opener of the directory placed it, which moved what it held.
            if (o.adopt) return true;
            // CellB's earlier names (statewalker/cellb.dev#274): its databases move in, its
            // alarms into the namespace's metadata.sqlite, its class record goes.
            const former = [storage, ...(o.formerStorages ?? [])];
            const moved = moveLegacyDatabases(layout, storage, former);
            moveLegacyAlarms(layout, storage, moved, former);
            removeLegacyRecord(dir as string);
            return true;
          },
          openNamespaceMetadata(storage: string) {
            const path = layout.metadataPath(storage);
            return path ? openAlarmTable(new NodeSqliteDriver(path, {})) : undefined;
          },
        }
      : {}),
    has(cellKey: string) {
      if (!dir) return false;
      const placed = layout?.databasePath(cellKey, { create: false });
      if (placed) return existsSync(placed);
      const statePath = workerdStatePath(cellKey);
      return existsSync(
        statePath ? join(dir, statePath) : `${dir}/${cellKey.replace(/[^\w.-]/g, "_")}.sqlite`,
      );
    },
    // A deleted class's files, with their WAL and journal, its objects' facets' among them
    // (`<Class>_<id>_facets_<segment>…`, own and loaded classes alike); in memory there is
    // nothing to delete.
    dropClass(storageName: string) {
      if (!dir || !existsSync(dir)) return;
      const prefix = storageName.replace(/[^\w.-]/g, "_").replace(/\./g, "\\.");
      const ours = new RegExp(
        `^${prefix}_[0-9a-f]{64}(_facets_[\\w-]+)*\\.sqlite(-wal|-shm|-journal)?$`,
      );
      for (const f of readdirSync(dir)) if (ours.test(f)) rmSync(join(dir, f), { force: true });
    },
  });
}

/** CellB's own alarm index before workerd's layout (`__cellb/alarms`, flat). */
const LEGACY_ALARMS = "__cellb_alarms.sqlite";
/** CellB's record of applied class migrations, which workerd's format no longer keeps. */
const LEGACY_RECORD = "__cellb_migrations.sqlite";

/**
 * The alarms CellB's own index held for storage `storage` move into its namespace's
 * metadata.sqlite (`_cf_ALARM`), with the name the moved objects recorded (`_cf_METADATA` key
 * 0x63656c6c, which workerd's format no longer writes); the index goes once it is empty.
 */
function moveLegacyAlarms(
  layout: WorkerdDataLayout,
  storage: string,
  moved: string[],
  former: readonly string[] = [storage],
) {
  const meta = layout.metadataPath(storage);
  if (!meta) return;
  // Opening the namespace's metadata.sqlite creates it, as workerd does at start.
  const target = openAlarmTable(new NodeSqliteDriver(meta, {}));
  try {
    const file = join(layout.root, LEGACY_ALARMS);
    if (existsSync(file)) {
      const index = new NodeSqliteDriver(file, {});
      let left = 0;
      try {
        const has = index.exec(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'alarms'",
          [],
        ).rows.length;
        if (has) {
          const named = index
            .exec("PRAGMA table_info(alarms)", [])
            .rows.some((r) => r[1] === "name");
          const among = `class_name IN (${former.map(() => "?").join(", ")})`;
          const rows = index.exec(
            `SELECT id_hex, at, ${named ? "name" : "NULL"} FROM alarms WHERE ${among}`,
            [...former],
          ).rows;
          for (const [id, at, name] of rows)
            target.exec(
              "INSERT INTO _cf_ALARM VALUES(?, ?, ?) ON CONFLICT DO UPDATE SET scheduled_time = excluded.scheduled_time, actor_name = COALESCE(excluded.actor_name, _cf_ALARM.actor_name)",
              [String(id), BigInt(Math.trunc(Number(at))) * 1_000_000n, name ?? null],
            );
          index.exec(`DELETE FROM alarms WHERE ${among}`, [...former]);
          left = Number(index.exec("SELECT count(*) FROM alarms", []).rows[0][0]);
        }
      } finally {
        index.close();
      }
      if (!left) removeDatabase(file);
    }
    for (const key of moved) {
      const [, id, ...facets] = key.split("/");
      if (facets.length) continue;
      const db = new NodeSqliteDriver(layout.databasePath(key) as string, {});
      try {
        const has = db.exec(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_cf_METADATA'",
          [],
        ).rows.length;
        if (!has) continue;
        const name = db.exec("SELECT value FROM _cf_METADATA WHERE key = ?", [LEGACY_NAME_KEY])
          .rows[0]?.[0];
        if (name == null) continue;
        // workerd keeps the name with the alarm only (`_cf_ALARM.actor_name`).
        target.exec(
          "UPDATE _cf_ALARM SET actor_name = ? WHERE actor_id = ? AND actor_name IS NULL",
          [new TextDecoder().decode(name as Uint8Array), id],
        );
        db.exec("DELETE FROM _cf_METADATA WHERE key = ?", [LEGACY_NAME_KEY]);
      } finally {
        db.close();
      }
    }
  } finally {
    target.close();
  }
}

/** The `_cf_METADATA` key CellB recorded an object's name under before (`"cell"`). */
const LEGACY_NAME_KEY = 0x63656c6c;

/** CellB's class-migration record: workerd's format derives its class keys from the config. */
function removeLegacyRecord(dir: string) {
  const file = join(dir, LEGACY_RECORD);
  if (existsSync(file)) removeDatabase(file);
}
