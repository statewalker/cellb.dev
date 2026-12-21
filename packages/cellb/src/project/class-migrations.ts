// Durable Object class migrations (`migrations` of wrangler.json), as Cloudflare applies them
// (statewalker/cellb.dev#182): a tag is applied once per project, in order; `new_classes` and
// `new_sqlite_classes` create classes, `renamed_classes` keeps a class's objects and their storage
// under its new name, and `deleted_classes` deletes a class's objects and their storage.
//
// A class's objects are stored under its *storage name*, the first segment of their cell keys
// (`<storage>/<id>`), and their ids derive from it (the namespace key). A class keeps the storage
// name it was created with through every rename, so a rename moves nothing: the new name reaches
// the same cells and the same ids, in every store (Node files, a browser's OPFS pool, a bucket,
// shards). A class created under a name whose storage is taken (by a renamed or deleted class)
// gets a fresh one, `<name>.<n>`: a class name is an identifier, so it never holds a dot.
//
// The record lives with the project's data, in CellB's own database `__cellb/migrations`: the
// tags applied, the live classes and their storage names, the storage names ever used, and the
// deleted ones whose cells are still to delete. A start applies the tags the record lacks in one
// transaction, so a migration is all or nothing; it then deletes the cells of deleted classes
// and marks them deleted, so a delete interrupted half-way resumes on the next start.
import type { OpenCellSql, SyncSqlDriver } from "../ports.js";

/** One entry of wrangler's `migrations`. */
export interface ClassMigration {
  tag: string;
  new_sqlite_classes?: string[];
  new_classes?: string[];
  renamed_classes?: { from: string; to: string }[];
  deleted_classes?: string[];
}

/** The classes as the applied migrations leave them. */
export interface ClassMigrationState {
  /** A live class's storage name; undefined for a class no migration created. */
  storageOf(className: string): string | undefined;
  /** The live classes the migrations created (renamed ones under their new name). */
  live(): string[];
  /** The tag that deleted a class, if it was deleted and not created again. */
  deletedBy(className: string): string | undefined;
  /** Whether a storage name is taken (by a live, renamed or deleted class). */
  taken(storage: string): boolean;
  /** What could not be applied or deleted, as `createProjectRuntime(...).unsupported` lines. */
  unsupported: string[];
}

export const MIGRATIONS_DB = "__cellb/migrations";

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS tags (seq INTEGER PRIMARY KEY, tag TEXT NOT NULL UNIQUE)",
  "CREATE TABLE IF NOT EXISTS classes (class TEXT PRIMARY KEY, storage TEXT NOT NULL)",
  // state: "live", "dropping" (deleted, its cells not deleted yet) or "deleted".
  "CREATE TABLE IF NOT EXISTS storages (storage TEXT PRIMARY KEY, state TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS deleted (class TEXT PRIMARY KEY, tag TEXT NOT NULL, storage TEXT NOT NULL)",
];

class Refused extends Error {}

/**
 * Applies the migrations the project's record lacks, and deletes the cells of deleted classes.
 * Call it before the project's runtime opens any cell.
 */
export function applyClassMigrations(
  openSql: OpenCellSql,
  migrations: readonly ClassMigration[],
  opts: { bucket?: boolean } = {},
): ClassMigrationState {
  const unsupported: string[] = [];
  const db = openSql(MIGRATIONS_DB);
  const q = (sql: string, params: unknown[] = []) => db.exec(sql, params).rows;
  const classes = new Map<string, string>();
  const storages = new Map<string, string>();
  const deleted = new Map<string, Deleted>();
  try {
    // IMMEDIATE: shards of one project sharing the record apply each tag once between them. The
    // schema is made in the same transaction: on OPFS each commit costs a journal's writes and
    // syncs (#468).
    q("BEGIN IMMEDIATE");
    try {
      for (const s of SCHEMA) q(s);
      const applied = new Set(q("SELECT tag FROM tags").map((r) => r[0] as string));
      for (const [c, s] of q("SELECT class, storage FROM classes"))
        classes.set(c as string, s as string);
      for (const [s, st] of q("SELECT storage, state FROM storages"))
        storages.set(s as string, st as string);
      for (const [c, tag, storage] of q("SELECT class, tag, storage FROM deleted"))
        deleted.set(c as string, { tag: tag as string, storage: storage as string });
      const pending = migrations.filter((m) => !applied.has(m.tag));
      for (const m of pending) {
        // Applied to copies: a migration that is refused leaves no trace.
        const next = {
          classes: new Map(classes),
          storages: new Map(storages),
          deleted: new Map(deleted),
        };
        try {
          applyOne(m, next);
        } catch (e) {
          if (!(e instanceof Refused)) throw e;
          unsupported.push(
            `migrations[${m.tag}]: ${e.message} (not applied, nor the tags after it)`,
          );
          break;
        }
        replace(classes, next.classes);
        replace(storages, next.storages);
        replace(deleted, next.deleted);
        q("INSERT INTO tags (tag) VALUES (?)", [m.tag]);
      }
      q("DELETE FROM classes");
      for (const [c, s] of classes) q("INSERT INTO classes VALUES (?, ?)", [c, s]);
      q("DELETE FROM storages");
      for (const [s, st] of storages) q("INSERT INTO storages VALUES (?, ?)", [s, st]);
      q("DELETE FROM deleted");
      for (const [c, d] of deleted)
        q("INSERT INTO deleted VALUES (?, ?, ?)", [c, d.tag, d.storage]);
      q("COMMIT");
    } catch (e) {
      try {
        q("ROLLBACK");
      } catch {
        // already rolled back
      }
      throw e;
    }
    // A bucket host opens CellB's own databases in memory (its cells live in the bucket), so this
    // record starts empty at each start and every tag applies again from the config: the same
    // storage names only while the config keeps every migration that renamed or deleted a class.
    if (
      opts.bucket &&
      migrations.some((m) => m.renamed_classes?.length || m.deleted_classes?.length)
    )
      unsupported.push(
        "migrations: this host keeps no record of the tags applied across starts (its cells are in a bucket): keep every renamed_classes and deleted_classes migration in the config",
      );
    // Deleted classes whose cells are still stored: delete them now, before any cell opens.
    for (const [storage, state] of storages) {
      if (state !== "dropping") continue;
      const name = deletedName(deleted, storage);
      if (!openSql.dropClass) {
        unsupported.push(
          `migrations: the storage of deleted class "${name}" is not deleted (this host's store cannot delete a class's cells); its objects are no longer reachable`,
        );
        continue;
      }
      try {
        openSql.dropClass(storage);
        dropAlarms(openSql, storage);
      } catch (e) {
        unsupported.push(
          `migrations: the storage of deleted class "${name}" is not deleted yet (${(e as Error).message}); the next start tries again`,
        );
        continue;
      }
      if (opts.bucket)
        unsupported.push(
          `migrations: the bucket keeps the cells of deleted class "${name}"; its objects are no longer reachable`,
        );
      storages.set(storage, "deleted");
      q("UPDATE storages SET state = 'deleted' WHERE storage = ?", [storage]);
    }
  } finally {
    db.close();
  }
  return {
    storageOf: (c) => classes.get(c),
    live: () => [...classes.keys()],
    deletedBy: (c) => deleted.get(c)?.tag,
    taken: (s) => storages.has(s),
    unsupported,
  };
}

function replace<K, V>(target: Map<K, V>, from: Map<K, V>) {
  target.clear();
  for (const [k, v] of from) target.set(k, v);
}

interface Deleted {
  tag: string;
  storage: string;
}

/** The name of the class a storage belonged to when it was deleted, for messages. */
function deletedName(deleted: Map<string, Deleted>, storage: string): string {
  for (const [c, d] of deleted) if (d.storage === storage) return c;
  // Created again since: a storage name is the class's first name, or `<name>.<n>`.
  return storage.replace(/\.\d+$/, "");
}

function applyOne(
  m: ClassMigration,
  s: { classes: Map<string, string>; storages: Map<string, string>; deleted: Map<string, Deleted> },
) {
  if (typeof m.tag !== "string" || !m.tag) throw new Refused("a migration needs a tag");
  // Cloudflare's order within a migration: new classes, renames, deletes.
  for (const c of [...(m.new_sqlite_classes ?? []), ...(m.new_classes ?? [])]) {
    if (s.classes.has(c)) continue; // already there: nothing to create
    let storage = c;
    for (let n = 2; s.storages.has(storage); n++) storage = `${c}.${n}`;
    s.classes.set(c, storage);
    s.storages.set(storage, "live");
    s.deleted.delete(c);
  }
  for (const { from, to } of m.renamed_classes ?? []) {
    const storage = s.classes.get(from);
    if (storage === undefined) throw new Refused(`renamed_classes: no class "${from}" to rename`);
    if (s.classes.has(to)) throw new Refused(`renamed_classes: class "${to}" already exists`);
    s.classes.delete(from);
    s.classes.set(to, storage);
    s.deleted.delete(to);
  }
  for (const c of m.deleted_classes ?? []) {
    const storage = s.classes.get(c);
    if (storage === undefined) throw new Refused(`deleted_classes: no class "${c}" to delete`);
    s.classes.delete(c);
    s.storages.set(storage, "dropping");
    s.deleted.set(c, { tag: m.tag, storage });
  }
}

/** The alarms of a deleted class's objects, in the runtime's alarm index: none fires again. */
function dropAlarms(openSql: OpenCellSql, storage: string) {
  let db: SyncSqlDriver | undefined;
  try {
    db = openSql("__cellb/alarms");
    const has = db.exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'alarms'",
      [],
    );
    if (has.rows.length) db.exec("DELETE FROM alarms WHERE class_name = ?", [storage]);
  } finally {
    db?.close();
  }
}

/**
 * The classes as `workerd serve` derives them from the config (cli/wrangler.rs `classes`), for
 * workerd's storage format: nothing is recorded or deleted (statewalker/cellb.dev#274). Within a
 * migration, in wrangler's order: deletes, renames, then new classes. A class keeps the key it
 * was created with through renames; a class created under a key an earlier class used gets
 * `<name>~<n>` and starts empty; a deleted class's objects stay where they are, unreachable. A
 * bound class no migration created is keyed by its name (`<name>~<n>` if taken). workerd
 * refuses to start on a migration it cannot apply; CellB reports it and applies none after it.
 */
export function workerdClassMigrations(
  migrations: readonly ClassMigration[],
  bound: readonly string[] = [],
): ClassMigrationState {
  const unsupported: string[] = [];
  const classes = new Map<string, string>(); // class → key, in creation order
  const used: string[] = [];
  const key = (c: string) => {
    let k = c;
    for (let n = 1; used.includes(k); n++) k = `${c}~${n}`;
    used.push(k);
    return k;
  };
  for (const m of migrations) {
    const next = new Map(classes);
    const usedBefore = used.length;
    try {
      for (const c of m.deleted_classes ?? []) {
        if (!next.has(c)) throw new Refused(`deleted class ${c} does not exist`);
        next.delete(c);
      }
      for (const { from, to } of m.renamed_classes ?? []) {
        if (!next.has(from)) throw new Refused(`renamed class ${from} does not exist`);
        if (next.has(to)) throw new Refused(`renamed-to class ${to} already exists`);
        // keeps its key and its place among the classes
        const entries = [...next].map(([c, v]): [string, string] => [c === from ? to : c, v]);
        replace(next, new Map(entries));
      }
      for (const c of [...(m.new_classes ?? []), ...(m.new_sqlite_classes ?? [])]) {
        if (next.has(c)) throw new Refused(`new class ${c} already exists`);
        next.set(c, key(c));
      }
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      used.length = usedBefore;
      unsupported.push(`migrations[${m.tag}]: ${e.message} (not applied, nor the tags after it)`);
      break;
    }
    replace(classes, next);
  }
  const live = [...classes.keys()];
  for (const c of bound) if (!classes.has(c)) classes.set(c, key(c));
  return {
    storageOf: (c) => classes.get(c),
    live: () => live,
    deletedBy: () => undefined,
    taken: () => false,
    unsupported,
  };
}
