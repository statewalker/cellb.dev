/**
 * A fragment's files across the shards of a browser fragment host (statewalker/cellb.dev#261):
 * what each shard's OPFS pool holds merged into one export, and an export split back into the
 * shards that own each object. Each shard keeps its own alarm index, holding the alarms of the
 * objects it owns: CellB's own (`__cellb_alarms.sqlite`, celld's format) or, in workerd's layout,
 * each namespace's `<dir>/metadata.sqlite` (`_cf_ALARM`, statewalker/cellb.dev#274). An export
 * holds one of each, every shard's rows in it, as a single runtime keeps it.
 */
import { shardOf } from "../core/shard.js";
import type { SyncSqlDriver } from "../ports.js";
import { shardOfCellFile } from "./browser-fragment-handovers.js";

/** A database in memory, made from an image or empty. */
export type MemoryDatabase = SyncSqlDriver & {
  restore(image: Uint8Array): void;
  image(): Uint8Array;
};

/** CellB's own alarm index (core/alarms.ts) in a pool. */
export const ALARMS_FILE = "__cellb_alarms.sqlite";
const ALARM_COLUMNS = "cell_key, class_name, id_hex, at";

/** Whether `name` is a namespace's `metadata.sqlite` in workerd's layout. */
export const isNamespaceMetadata = (name: string) => /(^|\/)metadata\.sqlite$/.test(name);

const tableExists = (db: SyncSqlDriver, table: string) =>
  db.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [table]).rows.length > 0;

/** An alarm index's rows (`cell_key, class_name, id_hex, at`). */
export function alarmRows(index: SyncSqlDriver): unknown[][] {
  return tableExists(index, "alarms")
    ? index.exec(`SELECT ${ALARM_COLUMNS} FROM alarms`, []).rows
    : [];
}

/** Adds rows to an alarm index, made as core/alarms.ts makes it. */
export function writeAlarmRows(index: SyncSqlDriver, rows: unknown[][]): void {
  index.exec(
    "CREATE TABLE IF NOT EXISTS alarms (cell_key TEXT PRIMARY KEY, class_name TEXT, id_hex TEXT, at INTEGER)",
    [],
  );
  for (const row of rows)
    index.exec(`INSERT OR REPLACE INTO alarms (${ALARM_COLUMNS}) VALUES (?, ?, ?, ?)`, row);
}

/** A metadata.sqlite's `_cf_ALARM` rows (`actor_id, scheduled_time, actor_name`). */
function metadataRows(db: SyncSqlDriver): unknown[][] {
  if (!tableExists(db, "_cf_ALARM")) return [];
  return db.exec("SELECT actor_id, scheduled_time, actor_name FROM _cf_ALARM", []).rows;
}

const withImage = <T>(
  open: () => MemoryDatabase,
  image: Uint8Array | undefined,
  fn: (db: MemoryDatabase) => T,
): T => {
  const db = open();
  try {
    if (image) db.restore(image);
    return fn(db);
  } finally {
    db.close();
  }
};

/**
 * One export from every shard's files (`shards[n]`: shard n's `[path, bytes]`, as its pool's
 * `exportFiles()` gives them). A cell's database is taken from the first shard that holds it
 * with data; the alarm indexes are merged: `__cellb_alarms.sqlite` made anew with every shard's
 * rows, each `metadata.sqlite` the first shard's with the other shards' `_cf_ALARM` rows added.
 */
export function mergeShardFiles(
  shards: readonly (readonly [string, Uint8Array][])[],
  open: () => MemoryDatabase,
): [string, Uint8Array][] {
  const out = new Map<string, Uint8Array>();
  let alarms: unknown[][] | undefined;
  const metadata = new Map<string, { base: Uint8Array; rows: unknown[][] }>();
  for (const files of shards)
    for (const [name, bytes] of files) {
      if (name === ALARMS_FILE) {
        alarms = [...(alarms ?? []), ...withImage(open, bytes, alarmRows)];
      } else if (isNamespaceMetadata(name)) {
        const seen = metadata.get(name);
        if (!seen) metadata.set(name, { base: bytes, rows: [] });
        else seen.rows.push(...withImage(open, bytes, metadataRows));
      } else if (bytes.byteLength && !out.has(name)) out.set(name, bytes); // empty: no data
    }
  if (alarms?.length)
    out.set(
      ALARMS_FILE,
      withImage(open, undefined, (db) => {
        writeAlarmRows(db, alarms ?? []);
        return db.image();
      }),
    );
  for (const [name, { base, rows }] of metadata)
    out.set(
      name,
      rows.length
        ? withImage(open, base, (db) => {
            for (const row of rows)
              db.exec(
                "INSERT OR REPLACE INTO _cf_ALARM (actor_id, scheduled_time, actor_name) VALUES (?, ?, ?)",
                row,
              );
            return db.image();
          })
        : base,
    );
  return [...out].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** A Workflow instance's database under the key a single runtime keeps it by, workerd's own. */
const SINGLE_RUNTIME_INSTANCE = /^workflows\/(miniflare-workflows-.+)\/[0-9a-f]{64}\.sqlite$/;

/**
 * An export split into the shards whose pools take each file (`shardOfCellFile`): a cell's
 * database to its object's shard, each `metadata.sqlite` to every shard owning one of its alarms
 * with only those rows (to shard 0 when it holds none), and `__cellb_alarms.sqlite`'s rows by the
 * shard of each object (`alarms`, written into that shard's own index). Throws on Workflow
 * instances a single runtime kept (statewalker/statewalker-root#1220): shards know them by other
 * ids, so they would be stored here and never run again.
 */
export function splitShardFiles(
  files: readonly [string, Uint8Array][],
  shards: number,
  open: () => MemoryDatabase,
): { files: Map<number, [string, Uint8Array][]>; alarms: Map<number, unknown[][]> } {
  const instances = files.flatMap(([name]) => SINGLE_RUNTIME_INSTANCE.exec(name)?.[1] ?? []);
  if (instances.length)
    throw new Error(
      `shards cannot take ${instances.length} Workflow instance(s) of a single runtime (${[...new Set(instances)].join(", ")}): nothing was imported`,
    );
  const byShard = new Map<number, [string, Uint8Array][]>();
  const alarms = new Map<number, unknown[][]>();
  const add = (shard: number, file: [string, Uint8Array]) =>
    byShard.set(shard, [...(byShard.get(shard) ?? []), file]);
  for (const [name, bytes] of files) {
    if (name === ALARMS_FILE) {
      for (const row of withImage(open, bytes, alarmRows)) {
        const shard = shardOf(String(row[2]), shards);
        alarms.set(shard, [...(alarms.get(shard) ?? []), row]);
      }
      continue;
    }
    if (isNamespaceMetadata(name)) {
      const owners = new Set(
        withImage(open, bytes, metadataRows).map((r) => shardOf(String(r[0]), shards)),
      );
      if (owners.size <= 1) {
        add(owners.size ? [...owners][0] : 0, [name, bytes]);
        continue;
      }
      for (const shard of [...owners].sort((a, b) => a - b))
        add(shard, [
          name,
          withImage(open, bytes, (db) => {
            for (const [id] of metadataRows(db))
              if (shardOf(String(id), shards) !== shard)
                db.exec("DELETE FROM _cf_ALARM WHERE actor_id = ?", [id]);
            return db.image();
          }),
        ]);
      continue;
    }
    add(shardOfCellFile(name, shards), [name, bytes]);
  }
  return { files: byShard, alarms };
}
