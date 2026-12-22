import type { SyncSqlDriver } from "../ports.js";

/**
 * Databases kept where `workerd serve` keeps a bundled service's Durable Objects (kv.js's
 * `KVNamespace`, queues.js's `QueueShard`): such a namespace's storage name is
 * `workerd-state:<dir, its "/" written ":">` (`workerd-state:kv:KVNamespace`), so its cell key
 * `<storage>/<id>` keeps one "/" as every other's. The key is the file
 * `<state dir>/<dir>/<id>.sqlite`, and `<storage>/metadata` that namespace's alarm index,
 * `<dir>/metadata.sqlite`, as workerd's disk service lays them out under `--data-dir`.
 * Openers (`nodeSqliteOpener`, the OPFS pool) place such keys by these paths; every other key
 * keeps its flat name.
 */
export const WORKERD_STATE = "workerd-state:";

/** The storage name of a bundled service's namespace kept in `dir` (`kv/KVNamespace`). */
export const workerdStateStorage = (dir: string) => `${WORKERD_STATE}${dir.split("/").join(":")}`;

/** The path of a cell key's database relative to the state directory, or undefined. */
export function workerdStatePath(cellKey: string): string | undefined {
  if (!cellKey.startsWith(WORKERD_STATE)) return undefined;
  const slash = cellKey.indexOf("/");
  if (slash < 0 || cellKey.indexOf("/", slash + 1) >= 0) return undefined;
  const segments = [
    ...cellKey.slice(WORKERD_STATE.length, slash).split(":"),
    cellKey.slice(slash + 1),
  ];
  if (segments.some((s) => !/^[\w.-]+$/.test(s) || s === "." || s === "..")) return undefined;
  return `${segments.join("/")}.sqlite`;
}

/**
 * The Worker and class a workerd cluster names an object of storage `storage` by, between its
 * nodes (`WorkerdDebugPort.getActor`): a bundled service's (`workerd-state:<kind>:<Class>`) is
 * class `<Class>` of the service's own Worker, `<script>-<kind>` (cli/project.rs names them so:
 * `<script>-kv`'s `KVNamespace`, `<script>-queues`' `QueueShard`, `<script>-d1`'s `D1Database`,
 * `<script>-cron`'s `Schedule`); any other is class `storage` of the project's Worker `script`.
 */
export function workerdActorClass(
  storage: string,
  script: string,
): { service: string; className: string } {
  const kind = storage.startsWith(WORKERD_STATE)
    ? /^([\w.-]+):([\w.-]+)$/.exec(storage.slice(WORKERD_STATE.length))
    : null;
  return kind
    ? { service: `${script}-${kind[1]}`, className: kind[2] }
    : { service: script, className: storage };
}

/**
 * The storage of the object a workerd cluster names as class `className` of Worker `service`
 * (the inverse of {@link workerdActorClass}), for the project `script`; undefined for a Worker
 * that is not the project's nor one of its bundled services'.
 */
export function storageOfWorkerdActor(
  service: string,
  className: string,
  script: string,
): string | undefined {
  if (service === script) return className;
  if (!service.startsWith(`${script}-`)) return undefined;
  const kind = service.slice(script.length + 1);
  if (!/^[\w.-]+$/.test(kind) || !/^[\w.-]+$/.test(className)) return undefined;
  return workerdStateStorage(`${kind}/${className}`);
}

/** Whether a cell key is a namespace's alarm index (`metadata.sqlite`), not an object. */
export const isWorkerdAlarmIndex = (cellKey: string) =>
  cellKey.startsWith(WORKERD_STATE) && cellKey.endsWith("/metadata");

/**
 * workerd's alarm index of a namespace (server/alarm_store.rs): `_cf_ALARM`, one row per object
 * with an alarm, its time in nanoseconds and the name it was addressed by. The text of the
 * `CREATE TABLE` is workerd's, spaced as SQLite keeps it.
 */
export const WORKERD_ALARM_TABLE = `
    CREATE TABLE IF NOT EXISTS _cf_ALARM (
      actor_id TEXT PRIMARY KEY,
      scheduled_time INTEGER,
      actor_name TEXT
    ) WITHOUT ROWID;
  `;
export const WORKERD_ALARM_SET = `
            INSERT INTO _cf_ALARM VALUES(?, ?, ?)
              ON CONFLICT DO UPDATE SET scheduled_time = excluded.scheduled_time,
                actor_name = COALESCE(excluded.actor_name, _cf_ALARM.actor_name);
            `;
export const WORKERD_ALARM_REMOVE = `
            DELETE FROM _cf_ALARM WHERE actor_id = ?
            `;

/**
 * Keeps a namespace's alarm index as workerd's alarm store does: the database opened (and its
 * table created) at the first alarm change, a set alarm upserted with the object's name, a
 * removed one deleted.
 */
export function workerdAlarmIndex(
  open: () => SyncSqlDriver,
): (id: { toString(): string; name?: string }, at: number | null) => void {
  let db: SyncSqlDriver | undefined;
  return (id, at) => {
    if (!db) {
      db = open();
      db.exec("PRAGMA journal_mode = WAL", []);
      db.exec(WORKERD_ALARM_TABLE, []);
    }
    if (at === null) db.exec(WORKERD_ALARM_REMOVE, [id.toString()]);
    else
      db.exec(WORKERD_ALARM_SET, [
        id.toString(),
        BigInt(Math.trunc(at)) * 1_000_000n,
        id.name ?? null,
      ]);
  };
}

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
