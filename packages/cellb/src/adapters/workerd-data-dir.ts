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
 * A database's `-wal` and `-shm` sit beside it while it is open. Node only.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { percentDecode } from "../bucket/workerd-format.js";
import type { SyncSqlDriver } from "../ports.js";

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
const MAGIC = Uint8Array.of(0x57, 0xef, 0xb0, 0xc5, 0x5b, 0xce, 0xcd, 0xc4);
const MAX_ID = 0xffff;

/**
 * workerd's `FacetTreeIndex`: the facets of one object numbered in the order they were first
 * seen (1, 2, …; the root is 0), kept in an append-only file of `[parent: u16 LE, length: u16
 * LE, name]` entries after the magic number. A damaged tail (an entry cut short, an unknown
 * parent, an empty or repeated name) is cut off, as workerd cuts it.
 */
export class FacetTreeIndex {
  readonly #path: string;
  readonly #entries: { parent: number; name: string }[] = [];
  readonly #ids = new Map<string, number>();
  #offset = 0;
  constructor(path: string) {
    this.#path = path;
    const bytes = existsSync(path) ? new Uint8Array(readFileSync(path)) : new Uint8Array(0);
    if (bytes.byteLength <= MAGIC.length) {
      this.#write(0, MAGIC, true);
      this.#offset = MAGIC.length;
      return;
    }
    if (MAGIC.some((b, i) => bytes[i] !== b))
      throw new Error(`${path}: unknown magic number on facet tree index`);
    let at = MAGIC.length;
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
    if (at < bytes.byteLength) {
      const fd = openSync(path, "r+");
      try {
        ftruncateSync(fd, at); // the damaged tail
      } finally {
        closeSync(fd);
      }
    }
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
    this.#write(this.#offset, entry, false);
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
  #write(at: number, bytes: Uint8Array, create: boolean) {
    const fd = openSync(this.#path, create ? "w" : "r+");
    try {
      writeSync(fd, bytes, 0, bytes.byteLength, at);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}

// ---------------------------------------------------------------- where each database lives

/** A placed namespace: its objects' directory, relative to the state directory. */
interface Place {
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
 * The databases of a state directory laid out as workerd serve lays it out. Namespaces are
 * placed by the runtime (`OpenCellSql.namespace`) before any of their cells opens; a cell of a
 * namespace that is not placed has no path here.
 */
export class WorkerdDataLayout {
  readonly root: string;
  readonly #places = new Map<string, Place>();
  constructor(root: string) {
    this.root = root;
  }
  /** Places the objects of storage name `storage`, creating their directory as workerd does. */
  /** Places a namespace in `dir` (relative), else where workerd serve keeps `uniqueKey`. */
  place(storage: string, uniqueKey: string, dir?: string): Place | undefined {
    if (dir !== undefined && !dir.split("/").every(isServiceSegment)) return undefined;
    const service = serviceDirectoryOf(uniqueKey);
    const place = { uniqueKey, dir: dir ?? (service ? `${service}/${uniqueKey}` : uniqueKey) };
    this.#places.set(storage, place);
    mkdirSync(join(this.root, place.dir), { recursive: true });
    return place;
  }
  placeOf(storage: string): Place | undefined {
    return this.#places.get(storage);
  }
  /** The absolute path of a cell's database, or undefined when its namespace is not placed. */
  databasePath(cellKey: string, { create = true } = {}): string | undefined {
    const key = parseCellKey(cellKey);
    const place = key && this.#places.get(key.storage);
    if (!key || !place || !/^[0-9a-f]{64}$/.test(key.id)) return undefined;
    const dir = join(this.root, place.dir);
    if (!key.facets.length) return join(dir, `${key.id}.sqlite`);
    const indexFile = join(dir, `${key.id}.facets`);
    // Asked without creating: a facet with no number yet has no file.
    if (!create && !existsSync(indexFile)) return join(dir, `${key.id}.none.sqlite`);
    const index = new FacetTreeIndex(indexFile);
    let n = 0;
    for (const name of key.facets) {
      if (!create && index.find(n, name) === undefined) return join(dir, `${key.id}.none.sqlite`);
      n = index.getId(n, name);
    }
    return join(dir, `${key.id}.${n}.sqlite`);
  }
  /** The absolute path of a placed namespace's `metadata.sqlite`. */
  metadataPath(storage: string): string | undefined {
    const place = this.#places.get(storage);
    return place && join(this.root, place.dir, "metadata.sqlite");
  }
}

// ---------------------------------------------------------------- CellB's earlier names

/**
 * The flat name CellB gave a cell's database before (`<cell key with [^\w.-] as _>.sqlite`) back
 * to the cell key, for the files of storage `storage`: `<storage>_<id>(_facets_<segment>)*`, a
 * segment's `%XX` written `_XX`. Undefined for a name of another storage or another shape.
 */
export function legacyCellKey(file: string, storage: string): string | undefined {
  const prefix = `${storage.replace(/[^\w.-]/g, "_")}_`;
  if (!file.startsWith(prefix) || !file.endsWith(".sqlite")) return undefined;
  const rest = file.slice(prefix.length, -".sqlite".length);
  const m = /^([0-9a-f]{64})((?:_facets_(?:[A-Za-z0-9]|_[0-9A-F]{2})+)*)$/.exec(rest);
  if (!m) return undefined;
  const segments = m[2]
    .split("_facets_")
    .slice(1)
    .map((s) => s.replace(/_([0-9A-F]{2})/g, "%$1"));
  return [storage, m[1], ...segments.flatMap((s) => ["facets", s])].join("/");
}

const DB_SUFFIXES = ["", "-wal", "-shm", "-journal"];

/**
 * Moves the databases CellB kept for storage `storage` under its earlier flat names into
 * workerd's layout, once its namespace is placed (`place`): each root's and facet's database
 * (with its WAL) to its workerd path. A database already at its workerd path is kept, and the
 * flat one left. `former`: the storage names whose files are the namespace's (its own first).
 * Returns the cell keys moved (under `storage`).
 */
export function moveLegacyDatabases(
  layout: WorkerdDataLayout,
  storage: string,
  former: readonly string[] = [storage],
): string[] {
  if (!existsSync(layout.root)) return [];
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
  const files = readdirSync(layout.root, { withFileTypes: true })
    .filter((d) => d.isFile())
    .map(({ name: f }) => ({ f, key: keyOf(f) }))
    .filter((e): e is { f: string; key: string } => e.key !== undefined)
    .sort((a, b) => a.key.length - b.key.length || (a.key < b.key ? -1 : 1));
  for (const { f, key } of files) {
    const to = layout.databasePath(key);
    if (!to || existsSync(to)) continue;
    const from = join(layout.root, f);
    for (const s of ["-wal", ""]) if (existsSync(from + s)) renameSync(from + s, to + s);
    for (const s of ["-shm", "-journal"]) rmSync(from + s, { force: true });
    moved.push(key);
  }
  return moved;
}

/** Removes a database file and its companions. */
export function removeDatabase(path: string) {
  for (const s of DB_SUFFIXES) rmSync(path + s, { force: true });
}

/**
 * workerd's `_cf_ALARM` in a namespace's `metadata.sqlite`: one row per root object with an
 * alarm, its time in nanoseconds since the epoch, the name the object was addressed by if any.
 */
export function openAlarmTable(db: SyncSqlDriver): SyncSqlDriver {
  db.exec("PRAGMA journal_mode=WAL;", []);
  db.exec(ALARM_TABLE, []);
  const cols = db.exec("PRAGMA table_info(_cf_ALARM);", []).rows.map((r) => r[1]);
  if (!cols.includes("actor_name"))
    db.exec("ALTER TABLE _cf_ALARM ADD COLUMN actor_name TEXT;", []);
  return db;
}
