/**
 * Ports: the only things that differ between browser and server hosts.
 * Everything in `core/` depends on these interfaces and nothing else.
 */

import type { ObjectStore } from "./bucket/object-store.js";
import type { StoredData } from "./core/storage-format.js";

/** Result of one SQL statement, in array-of-arrays form (cheap to copy across ports). */
export interface SqlResult {
  columnNames: string[];
  rows: unknown[][];
  rowsWritten: number;
}

/**
 * SYNCHRONOUS SQLite driver, one per cell.
 * Browser: SQLite WASM + opfs-sahpool VFS inside a dedicated Worker.
 * Server: node:sqlite DatabaseSync / better-sqlite3 / bun:sqlite.
 */
export interface SyncSqlDriver {
  /** Executes one statement (or a param-less script, returning the last statement's result). */
  exec(sql: string, params: unknown[]): SqlResult;
  /** Size of the database in bytes (ctx.storage.sql.databaseSize). */
  databaseSize(): number;
  /**
   * Whether a transaction is open (SQLite's `sqlite3_get_autocommit() == 0`): after a failed
   * statement, tells whether SQLite rolled the transaction back by itself (I/O errors, a full
   * disk, out of memory). Optional; without it the storage asks SQLite with a statement.
   */
  inTransaction?(): boolean;
  /**
   * Runs `fn` with SQLite's defensive mode off, so the shadow tables of virtual tables (FTS5,
   * R*Tree) can be written, then on again. Optional: a driver whose SQLite has no defensive mode
   * on (node:sqlite before Node 24, SQLite WASM) runs `fn` as it is.
   */
  unguarded?<T>(fn: () => T): T;
  close(): void;
  /** Loads a named SQLite extension (e.g. "sqlite_vec" for celld's `sqlite_vec` flag). */
  loadExtension(name: string): void;
  /**
   * Change capture for transaction logs (SQLite session extension): `captureStart()` at
   * BEGIN, `captureTake()` after COMMIT returns the transaction's changeset (empty if none),
   * `applyChangeset()` replays one. `captureCoversRowidTables` is false when tables without
   * a PRIMARY KEY are invisible to the session (node:sqlite has no ROWID session option).
   */
  captureStart?(): void;
  captureTake?(): Uint8Array;
  captureDiscard?(): void;
  applyChangeset?(changeset: Uint8Array): void;
  readonly captureCoversRowidTables?: boolean;
  /** The database file page for page (page-level logs); defaults to image(). */
  pageImage?(): Uint8Array;
  /** Pages written since the previous call, when the driver can hook its file (SQLite WASM). */
  takeDirtyPages():
    | { pageSize: number; pageCount: number; pages: Map<number, Uint8Array> }
    | undefined;
  discardDirtyPages?(): void;
  /**
   * Whether the driver records the pages it writes for `takeDirtyPages()`. The object host
   * turns it off when its storage takes no pages, so writes are not copied only to be dropped
   * (statewalker/cellb.dev#194). A driver records by default.
   */
  recordPages?(on: boolean): void;
  /** Consistent image of the whole database (no transaction may be open). Needed for backups. */
  image?(): Uint8Array;
  /** Replaces the whole database with an image produced by `image()`. Needed for restores. */
  restore?(image: Uint8Array): void;
}

/**
 * Lease port: per-cell ownership, at most one live holder per cell key. `epoch` is a
 * monotonically increasing fencing token: every durable write of the holder must carry
 * it, so a paused ex-holder cannot overwrite its successor. (Browser shards are not
 * leased through this port: a shard worker holds the shard's Web Lock.)
 */
export interface LeaseHandle {
  readonly name: string;
  readonly epoch: number;
  /** Aborted when the holder must stop serving (renewal failed, deadline passed, fenced). */
  readonly lost: AbortSignal;
  release(): Promise<void>;
}

export interface Lease {
  tryAcquire(name: string): Promise<LeaseHandle | undefined>;
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** The files of a store's objects, all databases of the object closed (`OpenCellSql.objectFiles`). */
export interface ObjectFiles {
  /** Its files, by their name after the object's id; none when it stored nothing. */
  read(storage: string, id: string): [name: string, bytes: Uint8Array][];
  /** Replaces its files with `files`. */
  write(storage: string, id: string, files: readonly [name: string, bytes: Uint8Array][]): void;
  /** Settles when the store has room for `files` more files (an OPFS pool grows first). */
  room?(files: number): Promise<void>;
  /**
   * Why the object's files here may not be all its data: in a browser, a facet of a loaded Worker
   * with a Dedicated Worker of its own keeps its data in a pool of that worker.
   */
  incomplete?(storage: string, id: string): Promise<string | undefined>;
}

/** An earlier `uniqueKey` of a namespace, and how to read an object's name in its database. */
export interface FormerKey {
  key: string;
  nameOf(db: SyncSqlDriver): string | undefined;
}

/** Opens (or creates) the SQLite database of a cell. */
export type OpenCellSql = ((cellKey: string) => SyncSqlDriver) & {
  /**
   * Opening is synchronous, but a store may need time to make room (an OPFS pool grows
   * asynchronously). Called before a cell's first event: a promise to await before opening
   * `cellKey`, or undefined when it can open now. The runtime then opens it.
   */
  room?(cellKey: string): Promise<void> | undefined;
  /**
   * The closed facet `cellKey` moves to another isolate (an isolate's store): settles once that
   * isolate can open its database. A store another isolate can open at any time has none.
   */
  letGo?(cellKey: string): Promise<void>;
  /**
   * Deletes the stored cells of a Durable Object class: every cell whose key is
   * `<storageName>/<id>` (a `deleted_classes` migration, statewalker/cellb.dev#182). Called with no
   * cell of the class open. A store without it keeps them, and the migration reports it.
   */
  dropClass?(storageName: string): void;
  /**
   * A store laid out as `workerd serve --data-dir` (statewalker/cellb.dev#274): the cells of
   * storage name `storage` are the objects of workerd's namespace `uniqueKey`, kept in its
   * directory (adapters/workerd-data-dir.ts): `dir` when given (a bundled service's, as
   * `kv/KVNamespace`), else the one workerd serve gives `uniqueKey`. The cells CellB kept under
   * `formerStorages` (earlier storage names of that namespace) move in. The runtime places every
   * namespace of objects in workerd's format, before any of its cells opens. True when the store
   * keeps the namespace so, its alarm index (`openNamespaceMetadata`) included; false when it
   * keeps its own names (after moving the former storages' cells in, if it can). A store without
   * it keeps its own names.
   */
  namespace?(
    storage: string,
    uniqueKey: string,
    opts?: {
      dir?: string;
      formerStorages?: readonly string[];
      /**
       * An earlier `uniqueKey` of the namespace: the objects kept under it move in, each with the
       * id its name (its alarm's, or what `nameOf` reads in its database) has under `uniqueKey`.
       */
      formerKey?: FormerKey;
      /** Placed already by another opener of the same store: nothing moved in. */
      adopt?: boolean;
      /**
       * A namespace of workerd's cluster (`workerd serve --cluster-addr`): its directory is
       * marked as the cluster's, with an empty `.cluster` file.
       */
      cluster?: boolean;
      /**
       * A bundled service's namespace (KV, queues, D1, cron), placed in workerd's layout in
       * either storage format: only its own former storages move in. CellB's own records of the
       * project (the alarm index, the class-migration record) are left alone, since in celld's
       * format they are live.
       */
      service?: boolean;
    },
  ): boolean;
  /**
   * The `metadata.sqlite` of a namespace `namespace` placed (workerd's alarm index of it,
   * `_cf_ALARM`), created if missing; undefined when this store keeps none for it.
   */
  openNamespaceMetadata?(storage: string): SyncSqlDriver | undefined;
  /**
   * Called once the runtime has placed its namespaces, before it opens their `metadata.sqlite`
   * (as workerd serve does at start): a promise to await first when the store must make room
   * for them (an OPFS pool grows asynchronously), else undefined.
   */
  metadataRoom?(): Promise<void> | undefined;
  /**
   * Deletes the stored facet `cellKey` (`<root>/facets/<name>…`) of a placed namespace with the
   * facets beneath it, as workerd's `ctx.facets.delete` does: their databases removed, their
   * numbers kept in the root's `<id>.facets`. Answers what deletes them, to call with none of
   * their databases open; undefined when the store keeps no such layout for the cell (the caller
   * empties the facet instead).
   */
  deleteFacet?(cellKey: string): (() => void) | undefined;
  /**
   * `deleteFacet` itself answers undefined wherever a facet's files are not its only copy (an
   * isolate's store, whose host decides): it is asked even under a log or a backup.
   */
  decidesFacetDeletes?: boolean;
  /**
   * Whether the store holds a database for `cellKey`, without opening (and so creating) it:
   * how a project finds data an older layout left (celld's KV and queue cells). A store
   * without it is taken to hold none.
   */
  has?(cellKey: string): boolean;
  /**
   * Whether the store holds the cell `cellKey`, from its own listing, without opening (and so
   * creating) it: a store that keeps cells in LTX files of this node's (a browser's `ltx`
   * directory), where `has` cannot answer at once. Asked as `CellStorage.holds` is.
   */
  holds?(cellKey: string): Promise<boolean>;
  /**
   * Removes a database the runtime kept for itself (`__cellb/…`, as `__cellb/cron`) with its
   * journal and WAL, once what it held moved elsewhere. A store without it keeps the file.
   */
  removeOwn?(cellKey: string): void;
  /**
   * The data this store holds already, for choosing the objects' storage format of a runtime
   * that names none (core/storage-format.ts): what its files tell, for Worker `scriptName`'s
   * objects, and its name in messages. A store without it (memory) holds none.
   */
  storedData?(scriptName: string): StoredData;
  /**
   * The files of the objects of placed namespaces, for a move to another runtime
   * (core/object-moves.ts). Used with every database of the object closed. A store without it
   * (memory, or a layout of its own) moves no single object.
   */
  objectFiles?: ObjectFiles;
  /**
   * Facet `cellKey` starts in an isolate that keeps its data in a store of its own: this store
   * notes it, for `objectFiles.incomplete`. Throws when this store holds the facet's data and its
   * object came by a move (`moved`): the isolate would not find it.
   */
  isolatedFacet?(cellKey: string, moved: boolean): void;
};

/**
 * Durability port: called after every local commit. The output gate holds
 * outgoing responses until the returned promise resolves. The
 * durability adapters plug replication to a FilesApi (OPFS / S3) here; the default resolves at once.
 */
export interface CellDurability {
  committed(
    cellKey: string,
    info: {
      seq: number;
      changes?: CommitChanges;
      /** The committed database image (or a thunk producing it on demand). */
      image?: Uint8Array | (() => Uint8Array | undefined | Promise<Uint8Array | undefined>);
      /** The transaction's changed pages, when the driver hooks its file. */
      pages?: { pageSize: number; pageCount: number; pages: Map<number, Uint8Array> };
      epoch?: number;
    },
  ): Promise<void>;
  /**
   * celld's alarm wake index: after a commit that changed the alarm, its publication
   * (writer epoch, sequence, due time) — written once the commit is durable.
   */
  publishWake?(
    cellKey: string,
    wake: {
      epoch: number;
      sequence: number;
      at: number | null;
      /** The name the object was addressed by (workerd's index carries it). */
      name?: string;
      /** The alarm the object came with as it opened here, rather than one it set. */
      opened?: boolean;
    },
  ): Promise<void>;
  /**
   * Alarms published in the shared wake index (by any node), so this node can fire them.
   * `classNames` are the runtime's classes (workerd's index keys a namespace by a hash).
   */
  wakes?(
    classNames?: string[],
  ): Promise<{ cellKey: string; className: string; at: number; name?: string }[]>;
  /** Asks the runtime for the whole database image after each commit (page-level logs: LTX). */
  readonly capturePages?: boolean;
  /** Asks the runtime to capture each transaction's changes (transaction-log durability). */
  readonly captureChanges?: boolean;
}

/**
 * One committed transaction, as a log segment: schema statements, the row changes (a
 * SQLite changeset), and — only for drivers whose capture misses tables without a PRIMARY
 * KEY — the write statements on such tables. `logSeq` is stored in the database itself
 * (`_cf_METADATA`), so a snapshot knows which segments it already contains.
 */
export interface CommitChanges {
  logSeq: number;
  /** Fencing epoch of the owner that committed it (from the cell's lease), if owned. */
  epoch?: number;
  ddl: string[];
  changeset: Uint8Array;
  statements: [string, unknown[]][];
}

/** Serialization of KV values (CF uses V8 serialization; swap for webrun-msgpack later). */
export interface ValueCodec {
  encode(value: unknown): Uint8Array;
  decode(bytes: Uint8Array): unknown;
  /** Errors are written with workerd's `enhanced_error_serialization` (core/error-serialization.ts). */
  enhancedErrors?: boolean;
}

export interface BackupInfo {
  /** Local commit counter of the cell at snapshot time (monotonic per live instance). */
  seq: number;
  takenAt: number;
  reason: "interval" | "manual" | "close";
  /** Last transaction-log segment contained in the image (0 when no log is kept). */
  logSeq?: number;
}

/**
 * Durability by periodic backup: `save` receives a consistent SQLite image of a
 * cell whenever it changed since the last successful save (every `intervalMs`,
 * on `runtime.backupNow()` and on `runtime.close()`). `load` restores a cell
 * whose local database is empty, and under a cell lease replaces the local
 * database on every acquisition. RPO = interval: writes after the last
 * successful save can be lost with the local store (e.g. an evicted OPFS).
 */
export interface CellBackup {
  save(cellKey: string, image: Uint8Array, info: BackupInfo): Promise<void>;
  /**
   * The cell's image to restore, or undefined for none. `local`, when the host's own copy of the
   * cell is not empty, reads it: a storage that knows the copy is current (workerdBucket, as
   * workerd skips the restore of an object it held) answers "keep", and the host keeps it.
   */
  load?(
    cellKey: string,
    local?: () => Uint8Array | undefined,
  ): Promise<Uint8Array | undefined | "keep">;
  /** Transaction-log segments after `afterLogSeq`, in order (replayed after `load`). */
  replay?(cellKey: string, afterLogSeq: number): AsyncIterable<CommitChanges>;
  intervalMs?: number;
  onError?(cellKey: string, error: unknown): void;
}

/**
 * Where a runtime keeps its cells beyond the local SQLite files, as one bundle: a celld fleet
 * bucket (`celldBucket`) or a log on a FilesApi (`filesApiChangeLog`, `filesApiLtxLog`) fills
 * the members it has. The runtime owns it: `runtime.close()` takes the final backups first,
 * then calls `close()`.
 */
/** A directory of a store, where workerd's `bucket` services keep their objects. */
export interface ServicesBucket {
  store: ObjectStore;
  /** The directory: `services/`, or a workerd cluster's `v1/services/`. */
  prefix: string;
}

export interface CellStorage {
  /** The objects' format this storage holds (celldBucket: celld, workerdBucket: workerd). */
  format?: "celld" | "workerd";
  /**
   * Where a local store laid out as workerd's data directory keeps this storage's Durable
   * Object namespaces, relative to it: workerdBucket's `do`, as a node of workerd's cluster
   * keeps them (`workerd serve --cluster-addr`: `<data>/do/<uniqueKey>/`). Without it, the
   * namespaces are where `workerd serve` keeps them.
   */
  objectsDirectory?: string;
  durability?: CellDurability;
  backup?: CellBackup;
  /** Per-cell ownership: each object takes this lease before it opens (fencing epoch → log). */
  ownership?: Lease;
  /** Where R2 bindings keep their objects (a celld fleet bucket, in celld's layout). */
  objects?: ObjectStore;
  /**
   * Where workerd's `bucket` services keep their objects in the store every node or thread of
   * the storage reads (`ClusterBucket` in workerd.capnp): the service of path `<path>` (KV's
   * values over 64 KiB, `kv`) below `<prefix><path>/` of `store`. A workerd cluster's bucket
   * holds them below `v1/services/` (cluster.rs `services`, under the cluster's own `v1/`). A
   * storage whose nodes own its cells (`ownership`) is a cluster's.
   */
  services?: ServicesBucket;
  /**
   * Whether the storage holds the cell `cellKey`, written by any node: found from the storage's
   * own listing, neither opening nor claiming the cell (an open only to look would create it).
   */
  holds?(cellKey: string): Promise<boolean>;
  /**
   * Whether this node may act as the owner of its cells now: its lease holds, short of its end by
   * the margin a workerd cluster keeps (a cluster's storage). A write outside the cells' own (an
   * object moved into a services directory) is made only while it answers true.
   */
  authorized?(): boolean;
  close?(): Promise<void>;
}
