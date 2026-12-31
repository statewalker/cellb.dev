/**
 * `workerd serve --data-dir <dir>`'s layout of a project's Durable Objects (statewalker/cellb.dev#274),
 * as workerd 1.20261217.1 writes it (`server/cli/project.rs`, `server/server/actor.rs`,
 * `server/factory/worker-factory-actor.c++`, `server/facet-tree-index.c++`):
 *
 *   <dir>/<uniqueKey>/<id>.sqlite           a root object's database (`<script>-<class key>`)
 *   <dir>/<uniqueKey>/<id>.<n>.sqlite       facet number n of it
 *   <dir>/<uniqueKey>/<id>.facets           its facet tree index (the facets' numbers)
 *   <dir>/<uniqueKey>/metadata.sqlite       the namespace's alarms, `_cf_ALARM`
 *   <dir>/<service>/<uniqueKey>/…           a bundled Worker's objects: `d1/D1Database/`,
 *                                           `kv/KVNamespace/`, `queues/QueueShard/`, …
 *
 * Portable: the files are reached through `LayoutFiles`, a Node directory
 * (adapters/workerd-data-dir.ts) or a browser's OPFS pool (adapters/wasm-sqlite.ts), whose names
 * are the same paths.
 */
import { percentDecode } from "../bucket/workerd-format.js";
import type { FormerKey, ObjectFiles, SyncSqlDriver } from "../ports.js";
import { idFromName } from "./id.js";
import { legacyCellKey } from "./workerd-state.js";

/**
 * The files of a data directory, by `/`-separated paths relative to it. A database's companions
 * (`-wal`, `-shm`, `-journal`) are files of their own names.
 */
export interface LayoutFiles {
  exists(path: string): boolean;
  /** The file's bytes; undefined when there is none. */
  read(path: string): Uint8Array | undefined;
  /** Writes `bytes` at `at`, the file created (empty) first when `create`. */
  write(path: string, at: number, bytes: Uint8Array, create: boolean): void;
  truncate(path: string, size: number): void;
  /** Removes a file (never a directory); nothing when there is none. */
  remove(path: string): void;
  /** Creates a directory and its parents (a store without directories does nothing). */
  mkdir(dir: string): void;
  /** The names of the files directly in the data directory (CellB's earlier flat names). */
  topFiles(): string[];
  /** The names of the files directly in directory `dir`. */
  filesIn(dir: string): string[];
  /** Removes a directory if it is empty (a store without directories does nothing). */
  rmdir(dir: string): void;
  /** Moves a database (`-wal` with it, where there is one) to `to`. */
  moveDatabase(from: string, to: string): void;
}

/**
 * The directory of the state directory that holds the objects of a bundled Worker's namespace,
 * by its `uniqueKey` (cli/project.rs: each bundled Worker's disk is its own directory). A
 * namespace not listed (a project's own class) is in the state directory itself.
 */
export const SERVICE_DIRECTORIES: Readonly<Record<string, string>> = {
  D1Database: "d1",
  KVNamespace: "kv",
  QueueShard: "queues",
  Schedule: "cron",
};

/** The service directory of namespace `uniqueKey` (Workflows' instances in `workflows/`). */
export function serviceDirectoryOf(uniqueKey: string): string | undefined {
  if (uniqueKey.startsWith("miniflare-workflows-")) return "workflows";
  return SERVICE_DIRECTORIES[uniqueKey];
}

/** Whether `uniqueKey` names a directory of its own, as workerd requires in a cluster. */
export const isPathComponent = (uniqueKey: string) =>
  uniqueKey !== "" &&
  uniqueKey !== "." &&
  uniqueKey !== ".." &&
  !/[/\\:\0]/.test(uniqueKey) &&
  // a directory workerd keeps for itself or for a bundled Worker
  !["cache", "do", "files"].includes(uniqueKey);

/** A segment of a bundled service's directory (`kv/KVNamespace`). */
const isServiceSegment = (s: string) => /^[\w.~-]+$/.test(s) && s !== "." && s !== "..";

/** The text workerd creates `_cf_ALARM` with (alarm_store.rs: SQLite keeps it as written). */
export const ALARM_TABLE = `
    CREATE TABLE IF NOT EXISTS _cf_ALARM (
      actor_id TEXT PRIMARY KEY,
      scheduled_time INTEGER,
      actor_name TEXT
    ) WITHOUT ROWID;
  `;

// ---------------------------------------------------------------- the facet tree index

/** `0xc4cdce5bc5b0ef57`, little-endian: the first 8 bytes of a `<id>.facets` file. */
export const FACET_INDEX_MAGIC = Uint8Array.of(0x57, 0xef, 0xb0, 0xc5, 0x5b, 0xce, 0xcd, 0xc4);
const MAX_ID = 0xffff;

/**
 * workerd's `FacetTreeIndex`: the facets of one object numbered in the order they were first
 * seen (1, 2, …; the root is 0), kept in an append-only file of `[parent: u16 LE, length: u16
 * LE, name]` entries after the magic number. A damaged tail (an entry cut short, an unknown
 * parent, an empty or repeated name) is cut off, as workerd cuts it. Entries are never removed:
 * a facet deleted and made again gets its number back.
 */
export class FacetTreeIndex {
  readonly #files: LayoutFiles;
  readonly #path: string;
  readonly #entries: { parent: number; name: string }[] = [];
  readonly #ids = new Map<string, number>();
  #offset = 0;
  constructor(files: LayoutFiles, path: string) {
    this.#files = files;
    this.#path = path;
    const bytes = files.read(path) ?? new Uint8Array(0);
    const magic = FACET_INDEX_MAGIC;
    if (bytes.byteLength <= magic.length) {
      files.write(path, 0, magic, true);
      this.#offset = magic.length;
      return;
    }
    if (magic.some((b, i) => bytes[i] !== b))
      throw new Error(`${path}: unknown magic number on facet tree index`);
    let at = magic.length;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const dec = new TextDecoder();
    while (at + 4 <= bytes.byteLength) {
      if (this.#entries.length + 1 > MAX_ID) throw new Error("Maximum number of facets exceeded");
      const parent = view.getUint16(at, true);
      const length = view.getUint16(at + 2, true);
      if (length === 0 || at + 4 + length > bytes.byteLength) break;
      if (parent > this.#entries.length) break;
      const name = dec.decode(bytes.subarray(at + 4, at + 4 + length));
      const key = `${parent}/${name}`;
      if (this.#ids.has(key)) break;
      this.#entries.push({ parent, name });
      this.#ids.set(key, this.#entries.length);
      at += 4 + length;
    }
    this.#offset = at;
    if (at < bytes.byteLength) files.truncate(path, at); // the damaged tail
  }
  /** How many facets are numbered. */
  get size(): number {
    return this.#entries.length;
  }
  /** The number of facet `name` of facet `parent`, or undefined when it has none yet. */
  find(parent: number, name: string): number | undefined {
    return this.#ids.get(`${parent}/${name}`);
  }
  /** The number of facet `name` of facet `parent` (0: the root), given one if it has none. */
  getId(parent: number, name: string): number {
    const raw = new TextEncoder().encode(name);
    if (raw.byteLength === 0) throw new Error("Facet name cannot be empty");
    if (raw.byteLength > 0xffff) throw new Error("Facet name too long");
    if (parent > this.#entries.length) throw new Error("Invalid parent ID");
    const key = `${parent}/${name}`;
    const known = this.#ids.get(key);
    if (known !== undefined) return known;
    if (this.#entries.length + 1 > MAX_ID) throw new Error("Maximum number of facets exceeded");
    const entry = new Uint8Array(4 + raw.byteLength);
    const view = new DataView(entry.buffer);
    view.setUint16(0, parent, true);
    view.setUint16(2, raw.byteLength, true);
    entry.set(raw, 4);
    this.#files.write(this.#path, this.#offset, entry, false);
    this.#offset += entry.byteLength;
    this.#entries.push({ parent, name });
    const id = this.#entries.length;
    this.#ids.set(key, id);
    return id;
  }
  /** The children of facet `parent`, as `[id, name]`, by name (workerd's `forEachChild`). */
  children(parent: number): [number, string][] {
    const out: [number, string][] = [];
    this.#entries.forEach((e, i) => {
      if (e.parent === parent) out.push([i + 1, e.name]);
    });
    return out.sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  }
}

// ---------------------------------------------------------------- where each database lives

/** A placed namespace: its objects' directory, relative to the state directory. */
export interface Place {
  uniqueKey: string;
  /** `<service>/<uniqueKey>` or `<uniqueKey>`. */
  dir: string;
}

/** A cell key's parts: `<storage>/<id>[/facets/<segment>…]` (facet names percent-encoded). */
export function parseCellKey(
  cellKey: string,
): { storage: string; id: string; facets: string[] } | undefined {
  const parts = cellKey.split("/");
  if (parts.length < 2 || parts.length % 2 !== 0) return undefined;
  const [storage, id, ...rest] = parts;
  const facets: string[] = [];
  for (let i = 0; i < rest.length; i += 2) {
    if (rest[i] !== "facets") return undefined;
    facets.push(percentDecode(rest[i + 1]));
  }
  return { storage, id, facets };
}

/**
 * A facet's segment in a cell key, in workerd's format: its name with every byte but `A-Za-z0-9`
 * written `%XX` (`parseCellKey` decodes it).
 */
export function facetKeySegment(name: string): string {
  let out = "";
  for (const b of new TextEncoder().encode(name))
    out +=
      (b >= 48 && b <= 57) || (b >= 65 && b <= 90) || (b >= 97 && b <= 122)
        ? String.fromCharCode(b)
        : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  return out;
}

/** A database's companion files, the WAL first (one left behind would be replayed). */
export const DB_SUFFIXES = ["-wal", "-shm", "-journal", ""];

/**
 * The databases of a state directory laid out as workerd serve lays it out. Namespaces are
 * placed by the runtime (`OpenCellSql.namespace`) before any of their cells opens; a cell of a
 * namespace that is not placed has no path here. Paths are relative to the data directory
 * (`/`-separated).
 */
export class DataDirLayout {
  readonly files: LayoutFiles;
  readonly #places = new Map<string, Place>();
  constructor(files: LayoutFiles) {
    this.files = files;
  }
  /** Places a namespace in `dir` (relative), else where workerd serve keeps `uniqueKey`. */
  place(
    storage: string,
    uniqueKey: string,
    dir?: string,
    { cluster = false } = {},
  ): Place | undefined {
    if (dir !== undefined && !dir.split("/").every(isServiceSegment)) return undefined;
    const service = serviceDirectoryOf(uniqueKey);
    const place = { uniqueKey, dir: dir ?? (service ? `${service}/${uniqueKey}` : uniqueKey) };
    this.#places.set(storage, place);
    this.files.mkdir(place.dir);
    // workerd's `claim_directory`: a cluster's namespace directory is marked as the cluster's.
    const marker = `${place.dir}/.cluster`;
    if (cluster && !this.files.exists(marker)) this.files.write(marker, 0, new Uint8Array(0), true);
    return place;
  }
  placeOf(storage: string): Place | undefined {
    return this.#places.get(storage);
  }
  #object(cellKey: string) {
    const key = parseCellKey(cellKey);
    const place = key && this.#places.get(key.storage);
    if (!key || !place || !/^[0-9a-f]{64}$/.test(key.id)) return undefined;
    return { key, dir: place.dir };
  }
  /** The path of a cell's database, or undefined when its namespace is not placed. */
  databasePath(cellKey: string, { create = true } = {}): string | undefined {
    const o = this.#object(cellKey);
    if (!o) return undefined;
    const { key, dir } = o;
    if (!key.facets.length) return `${dir}/${key.id}.sqlite`;
    const indexFile = `${dir}/${key.id}.facets`;
    const none = `${dir}/${key.id}.none.sqlite`;
    // Asked without creating: a facet with no number yet has no file.
    if (!create && !this.files.exists(indexFile)) return none;
    const index = new FacetTreeIndex(this.files, indexFile);
    let n = 0;
    for (const name of key.facets) {
      if (!create && index.find(n, name) === undefined) return none;
      n = index.getId(n, name);
    }
    return `${dir}/${key.id}.${n}.sqlite`;
  }
  /**
   * What deletes facet `cellKey`'s database and its facets' (deepest first), as workerd's
   * `actor_storage_delete_facet`: numbered if it had no number (its parents too), its entries
   * kept in the index, each database's WAL before it; nothing without an index (no facet ever
   * stored). It answers the paths of the databases deleted. Undefined when the namespace is not
   * placed.
   */
  facetDeleter(cellKey: string): (() => string[]) | undefined {
    const o = this.#object(cellKey);
    if (!o?.key.facets.length) return undefined;
    const { key, dir } = o;
    return () => {
      const indexFile = `${dir}/${key.id}.facets`;
      if (!this.files.exists(indexFile)) return [];
      const index = new FacetTreeIndex(this.files, indexFile);
      let n = 0;
      for (const name of key.facets) n = index.getId(n, name);
      const removed: string[] = [];
      const remove = (id: number) => {
        for (const [child] of index.children(id)) remove(child);
        const db = `${dir}/${key.id}.${id}.sqlite`;
        for (const s of DB_SUFFIXES) this.files.remove(db + s);
        removed.push(db);
      };
      remove(n);
      return removed;
    };
  }
  /**
   * The files of a placed namespace's objects (`OpenCellSql.objectFiles`). `open(path)` opens a
   * database of the directory, to fold what an earlier run left in its WAL or journal into it.
   */
  objectFiles(open: (path: string) => SyncSqlDriver): ObjectFiles {
    const baseOf = (storage: string, id: string) => {
      const o = this.#object(`${storage}/${id}`);
      if (!o) throw new Error(`${storage}/${id}: its namespace is not laid out as workerd's`);
      return `${o.dir}/${id}`;
    };
    /** The object's facet index and the paths of its databases that exist. */
    const held = (base: string) => {
      const index = `${base}.facets`;
      const facets = this.files.exists(index)
        ? new FacetTreeIndex(this.files, index).size
        : undefined;
      const names = [".sqlite"];
      for (let n = 1; n <= (facets ?? 0); n++) names.push(`.${n}.sqlite`);
      return {
        databases: names.filter((n) => this.files.exists(base + n)),
        index: facets === undefined ? [] : [".facets"],
      };
    };
    return {
      read: (storage, id) => {
        const base = baseOf(storage, id);
        const { databases, index } = held(base);
        for (const name of databases) {
          if (!DB_SUFFIXES.some((s) => s && this.files.exists(base + name + s))) continue;
          const db = open(base + name);
          try {
            db.exec("SELECT count(*) FROM sqlite_master", []); // rolls a journal left hot back
            db.exec("PRAGMA wal_checkpoint(TRUNCATE)", []);
          } finally {
            db.close();
          }
        }
        return [...databases, ...index].flatMap((name): [string, Uint8Array][] => {
          const bytes = this.files.read(base + name);
          if (!bytes?.byteLength) return []; // a database nothing was written to
          // A rollback journal's header: a store without WAL (an OPFS pool) opens it, and the
          // others set WAL again.
          if (name !== ".facets") bytes.fill(1, 18, 20);
          return [[name, bytes]];
        });
      },
      write: (storage, id, files) => {
        const base = baseOf(storage, id);
        const { databases, index } = held(base);
        for (const name of databases)
          for (const s of DB_SUFFIXES) this.files.remove(base + name + s);
        for (const name of index) this.files.remove(base + name);
        for (const [name, bytes] of files) this.files.write(base + name, 0, bytes, true);
      },
    };
  }
  /** The cell keys of the numbered facets of object `cellKey`. */
  numberedFacets(cellKey: string): string[] {
    const o = this.#object(cellKey);
    const index = o && `${o.dir}/${o.key.id}.facets`;
    if (!index || !this.files.exists(index)) return [];
    const tree = new FacetTreeIndex(this.files, index);
    const out: string[] = [];
    const walk = (parent: number, key: string) => {
      for (const [n, name] of tree.children(parent)) {
        const facet = `${key}/facets/${facetKeySegment(name)}`;
        out.push(facet);
        walk(n, facet);
      }
    };
    walk(0, cellKey);
    return out;
  }
  /** The cell key of the object whose facet tree index is at `path`, in a placed namespace. */
  ownerOfIndex(path: string): string | undefined {
    const at = path.lastIndexOf("/");
    const id = /^([0-9a-f]{64})\.facets$/.exec(path.slice(at + 1))?.[1];
    for (const [storage, { dir }] of this.#places)
      if (id && dir === path.slice(0, at)) return `${storage}/${id}`;
    return undefined;
  }
  /** The path of a placed namespace's `metadata.sqlite`. */
  metadataPath(storage: string): string | undefined {
    const place = this.#places.get(storage);
    return place && `${place.dir}/metadata.sqlite`;
  }
}

// ---------------------------------------------------------------- CellB's earlier names

/**
 * Moves the databases CellB kept for storage `storage` under its earlier flat names into
 * workerd's layout, once its namespace is placed (`place`): each root's and facet's database
 * (with its WAL) to its workerd path. A database already at its workerd path is kept, and the
 * flat one left. `former`: the storage names whose files are the namespace's (its own first).
 * Returns the cell keys moved (under `storage`).
 */
export function moveLegacyDatabases(
  layout: DataDirLayout,
  storage: string,
  former: readonly string[] = [storage],
): string[] {
  const moved: string[] = [];
  // Roots first, then facets parents before children (shorter keys first): facet numbers are
  // given in that order. A file of a former storage name is the same cell under `storage`.
  const keyOf = (f: string) => {
    for (const name of former) {
      const key = legacyCellKey(f, name);
      if (key) return `${storage}${key.slice(name.length)}`;
    }
    return undefined;
  };
  const files = layout.files
    .topFiles()
    .map((f) => ({ f, key: keyOf(f) }))
    .filter((e): e is { f: string; key: string } => e.key !== undefined)
    .sort((a, b) => a.key.length - b.key.length || (a.key < b.key ? -1 : 1));
  for (const { f, key } of files) {
    const to = layout.databasePath(key);
    if (!to || layout.files.exists(to)) continue;
    layout.files.moveDatabase(f, to);
    for (const s of ["-shm", "-journal"]) layout.files.remove(f + s);
    moved.push(key);
  }
  return moved;
}

const sameBytes = (a?: Uint8Array, b?: Uint8Array) =>
  a?.byteLength === b?.byteLength && !!a?.every((x, i) => x === b?.[i]);

/** Whether the store holds objects of `storage` placed under `formerKey`, or older flat ones. */
export const heldUnder = (layout: DataDirLayout, storage: string, formerKey: string) =>
  layout.files.filesIn(formerKey).length > 0 ||
  layout.files.topFiles().some((f) => legacyCellKey(f, storage) !== undefined);

/**
 * The objects of namespace `storage`, placed now (`place`), that CellB kept in the directory of
 * another key, `formerKey` (Workflows' instances: statewalker/statewalker-root#1220): each gets the
 * id its name has under `uniqueKey`, its alarm with it. An object's name is its alarm's, else what
 * `nameOf` reads in its database. One that cannot move stays where it was, and is logged. Run again after a stop in the middle, it goes on.
 */
export function moveFromFormerKey(
  layout: DataDirLayout,
  storage: string,
  uniqueKey: string,
  { key: formerKey, nameOf }: FormerKey,
  open: (path: string) => SyncSqlDriver,
  metadata: () => SyncSqlDriver,
  log: (message: string) => void = console.warn,
): void {
  const { files } = layout;
  const held = files.filesIn(formerKey);
  if (!held.length) return;
  const index = `${formerKey}/metadata.sqlite`;
  const former = held.includes("metadata.sqlite")
    ? openAlarmTable(open(index), { wal: false })
    : undefined;
  let target: SyncSqlDriver | undefined;
  let kept = 0;
  try {
    const alarms = new Map(
      former
        ?.exec("SELECT actor_id, CAST(scheduled_time AS TEXT), actor_name FROM _cf_ALARM", [])
        .rows.map(([id, at, name]) => [
          String(id),
          { at: String(at), name: name as string | null },
        ]),
    );
    const ids = new Set([
      ...alarms.keys(),
      ...held.flatMap((f) => /^([0-9a-f]{64})\.sqlite$/.exec(f)?.[1] ?? []),
    ]);
    for (const id of ids) {
      const from = `${formerKey}/${id}.sqlite`;
      const alarm = alarms.get(id);
      let name = alarm?.name ?? undefined;
      try {
        if (files.exists(from)) {
          // Opened whatever its name's source: what an earlier run left in its WAL or journal is
          // folded into the file, which moves alone.
          const db = open(from);
          try {
            db.exec("SELECT count(*) FROM sqlite_master", []);
            name ??= nameOf(db);
          } finally {
            db.close();
          }
        }
        if (name === undefined) throw new Error("its name is unknown");
        const now = idFromName(uniqueKey, name).toString();
        const to = layout.databasePath(`${storage}/${now}`) as string;
        if (files.exists(from)) {
          if (!files.exists(to)) files.moveDatabase(from, to);
          else if (!sameBytes(files.read(from), files.read(to)))
            throw new Error(`"${name}" exists under its new id`);
          for (const s of DB_SUFFIXES) files.remove(from + s);
        }
        // After its database: an alarm would wake an empty object. Its old row goes last.
        if (alarm) {
          target ??= metadata();
          target.exec("INSERT OR IGNORE INTO _cf_ALARM VALUES(?, ?, ?)", [
            now,
            BigInt(alarm.at),
            name,
          ]);
          former?.exec("DELETE FROM _cf_ALARM WHERE actor_id = ?", [id]);
        }
      } catch (e) {
        kept++;
        log(`${from} stays where it was: ${(e as Error)?.message ?? e}`);
      }
    }
  } finally {
    former?.close();
    target?.close();
  }
  if (kept) return;
  for (const s of DB_SUFFIXES) files.remove(index + s);
  files.rmdir(formerKey);
}

/** CellB's own alarm index before workerd's layout (`__cellb/alarms`, flat). */
export const LEGACY_ALARMS = "__cellb_alarms.sqlite";
/** CellB's record of applied class migrations, which workerd's format no longer keeps. */
export const LEGACY_RECORD = "__cellb_migrations.sqlite";
/** The `_cf_METADATA` key CellB recorded an object's name under before (`"cell"`). */
const LEGACY_NAME_KEY = 0x63656c6c;

/**
 * workerd's `_cf_ALARM` in a namespace's `metadata.sqlite`: one row per root object with an
 * alarm, its time in nanoseconds since the epoch, the name the object was addressed by if any.
 * `wal: false` for a store without WAL (the OPFS pool: its databases are single files).
 */
export function openAlarmTable(db: SyncSqlDriver, { wal = true } = {}): SyncSqlDriver {
  if (wal) db.exec("PRAGMA journal_mode=WAL;", []);
  db.exec(ALARM_TABLE, []);
  const cols = db.exec("PRAGMA table_info(_cf_ALARM);", []).rows.map((r) => r[1]);
  if (!cols.includes("actor_name"))
    db.exec("ALTER TABLE _cf_ALARM ADD COLUMN actor_name TEXT;", []);
  return db;
}

/**
 * The alarms CellB's own index held for storage `storage` move into its namespace's
 * metadata.sqlite (`_cf_ALARM`), with the name the moved objects recorded (`_cf_METADATA` key
 * 0x63656c6c, which workerd's format no longer writes); the index goes once it is empty.
 * `open(path)` opens a database of the directory; `metadata` the namespace's alarm table, opened
 * only when there is something to move: the runtime opens (and so creates) every placed
 * namespace's at start, as workerd does, once its store has room for them (an OPFS pool grows
 * first).
 */
export function moveLegacyAlarms(
  layout: DataDirLayout,
  storage: string,
  moved: string[],
  open: (path: string) => SyncSqlDriver,
  metadata: () => SyncSqlDriver,
  former: readonly string[] = [storage],
) {
  let opened: SyncSqlDriver | undefined;
  const target = () => {
    opened ??= metadata();
    return opened;
  };
  try {
    if (layout.files.exists(LEGACY_ALARMS)) {
      const index = open(LEGACY_ALARMS);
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
            target().exec(
              "INSERT INTO _cf_ALARM VALUES(?, ?, ?) ON CONFLICT DO UPDATE SET scheduled_time = excluded.scheduled_time, actor_name = COALESCE(excluded.actor_name, _cf_ALARM.actor_name)",
              [String(id), BigInt(Math.trunc(Number(at))) * 1_000_000n, name ?? null],
            );
          index.exec(`DELETE FROM alarms WHERE ${among}`, [...former]);
          left = Number(index.exec("SELECT count(*) FROM alarms", []).rows[0][0]);
        }
      } finally {
        index.close();
      }
      if (!left) for (const s of DB_SUFFIXES) layout.files.remove(LEGACY_ALARMS + s);
    }
    for (const key of moved) {
      const [, id, ...facets] = key.split("/");
      if (facets.length) continue;
      const db = open(layout.databasePath(key) as string);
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
        target().exec(
          "UPDATE _cf_ALARM SET actor_name = ? WHERE actor_id = ? AND actor_name IS NULL",
          [new TextDecoder().decode(name as Uint8Array), id],
        );
        db.exec("DELETE FROM _cf_METADATA WHERE key = ?", [LEGACY_NAME_KEY]);
      } finally {
        db.close();
      }
    }
  } finally {
    opened?.close();
  }
}

/** CellB's class-migration record: workerd's format derives its class keys from the config. */
export function removeLegacyRecord(files: LayoutFiles) {
  if (files.exists(LEGACY_RECORD)) for (const s of DB_SUFFIXES) files.remove(LEGACY_RECORD + s);
}
