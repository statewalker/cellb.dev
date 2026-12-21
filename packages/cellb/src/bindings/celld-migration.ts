import type { FilesApi } from "@statewalker/webrun-files";
import { DurableObject } from "../core/durable-object.js";
import { idFromName } from "../core/id.js";
import type { OpenCellSql, SyncSqlDriver } from "../ports.js";
import { deserialize } from "../v8/serialize.js";

/**
 * Moves the KV entries and queued messages that CellB kept in celld's layout (before it ran
 * workerd's own services) into workerd's services, once, when a project first opens them:
 *
 * - a KV namespace was the cell `__KvNamespace/<idFromName("cells:v1:kv:__KvNamespace",
 *   "<id>/0")>`, rows in `__kv` (values over the inline limit in `<files>/kv-blobs/<cell id>/`);
 * - a queue was the cell `__Queue/<idFromName("cells:v1:queue:__Queue", "<queue>")>`, messages
 *   in `__queue_messages`.
 *
 * Each entry or message is written through the new binding (workerd's service then stores it
 * in its own format), and the old rows are deleted only once all of them were written: an
 * interrupted migration starts again at the next open, and a key written twice holds the same
 * value. What does not carry over: a KV entry's expiration less than 60 s away is written with
 * 60 s (workerd's minimum); a message's attempt count and timestamp start afresh, its remaining
 * delay is kept, and messages on their way to a dead-letter queue stay in the old cell.
 *
 * In a data directory the cells are files of this node: `migrateCelldKv` and
 * `migrateCelldQueue` open them directly, once `has` found them (cheap: no cell opened). In a
 * bucket they are the runtime's, owned by one node at a time: the move runs inside the old cell
 * (`CelldKvCell.moveKv`, `CelldQueueCell.moveQueue`), opened under the bucket's ownership once
 * the bucket's own listing found it (`CellStorage.holds`: opening a cell only to look would
 * create it). There, values over workerd KV's inline limit (64 KiB) stay in the old cell: workerd's
 * KV service keeps them as blobs on its disk, which a node of a fleet keeps to itself (in memory).
 */

const KV_NS = "cells:v1:kv:__KvNamespace";
const QUEUE_NS = "cells:v1:queue:__Queue";

export const celldKvCell = (namespace: string) =>
  `__KvNamespace/${idFromName(KV_NS, `${namespace}/0`).toString()}`;
export const celldQueueCell = (queue: string) =>
  `__Queue/${idFromName(QUEUE_NS, queue).toString()}`;

/** workerd's KV service keeps values up to this many bytes in its object; larger ones as blobs. */
export const WORKERD_KV_INLINE = 64 * 1024;

/** Whether celld-layout data of these namespaces or queues may exist (cheap: no cell opened). */
export function hasCelldData(
  openSql: OpenCellSql,
  kv: readonly string[],
  queues: readonly string[],
): boolean {
  const has = openSql.has?.bind(openSql);
  if (!has) return false;
  return kv.some((n) => has(celldKvCell(n))) || queues.some((q) => has(celldQueueCell(q)));
}

/** A cell's database, as the move reads and changes it. */
interface CellRows {
  all(query: string, ...params: unknown[]): unknown[][];
  run(query: string, ...params: unknown[]): void;
}

/** A cell file opened directly (a data directory's). */
const driverRows = (db: SyncSqlDriver): CellRows => ({
  all: (query, ...params) => db.exec(query, params).rows,
  run: (query, ...params) => void db.exec(query, params),
});

/** The cell's own `ctx.storage.sql` (a cell the runtime opened). */
type Sql = {
  exec(query: string, ...params: unknown[]): { raw(): Iterable<unknown[]>; toArray(): unknown[] };
};
const sqlRows = (sql: Sql): CellRows => ({
  all: (query, ...params) => [...sql.exec(query, ...params).raw()],
  run: (query, ...params) => void sql.exec(query, ...params).toArray(),
});

const tableExists = (db: CellRows, name: string) =>
  db.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).length > 0;

const bytesOf = (v: unknown) => (v instanceof Uint8Array ? v : new Uint8Array(v as ArrayBuffer));

async function readAll(files: FilesApi, path: string): Promise<Uint8Array | undefined> {
  if (!(await files.exists(path))) return undefined;
  const chunks: Uint8Array[] = [];
  for await (const c of files.read(path)) chunks.push(c);
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

interface KvPut {
  put(
    key: string,
    value: ArrayBuffer | Uint8Array,
    options?: { expiration?: number; metadata?: unknown },
  ): Promise<void>;
}

interface KvMove {
  /** Where the cell's values over celld's inline limit are (a data directory's files). */
  blobs?: { files: FilesApi; dir: string };
  /** Values over this many bytes (and blobs) stay in the cell; default: every value moves. */
  maxBytes?: number;
  now?: number;
}

/** What a move left in the old cell: values too large to move (`maxBytes`), keys workerd refuses. */
interface KvKept {
  large: string[];
  names: string[];
}

/**
 * Moves a celld KV cell's entries into `target`: how many moved, and what stays in the cell.
 * Expired entries are dropped; the moved and dropped rows go once all are written.
 */
async function moveKvRows(
  db: CellRows,
  target: KvPut,
  o: KvMove = {},
): Promise<{ moved: number; kept: KvKept }> {
  const kept: KvKept = { large: [], names: [] };
  if (!tableExists(db, "__kv")) return { moved: 0, kept };
  const now = o.now ?? Date.now();
  const rows = db.all("SELECT name, value, blob_id, metadata, expires_at FROM __kv ORDER BY name");
  const done: string[] = [];
  let moved = 0;
  for (const [name, value, blobId, metadata, expiresAt] of rows) {
    const key = String(name);
    const at = expiresAt == null ? undefined : Number(expiresAt);
    if (at !== undefined && at <= now) {
      done.push(key); // expired: celld no longer shows it
      continue;
    }
    // celld's KV took "." and "..", which workerd's refuses as key names: they could not be read.
    if (key === "." || key === "..") {
      kept.names.push(key);
      continue;
    }
    const inline = value == null ? new Uint8Array() : bytesOf(value);
    if (o.maxBytes !== undefined && (blobId != null || inline.byteLength > o.maxBytes)) {
      kept.large.push(key);
      continue;
    }
    let bytes = inline;
    if (blobId != null) {
      const blob = o.blobs && (await readAll(o.blobs.files, `${o.blobs.dir}/${blobId}`));
      if (!blob) throw new Error(`KV migration: blob ${blobId} of "${key}" is missing`);
      bytes = blob;
    }
    await target.put(key, bytes, {
      ...(at !== undefined && {
        expiration: Math.max(Math.ceil(at / 1000), Math.ceil(now / 1000) + 60),
      }),
      ...(metadata != null && { metadata: JSON.parse(String(metadata)) }),
    });
    done.push(key);
    moved++;
  }
  if (!kept.large.length && !kept.names.length) db.run("DELETE FROM __kv");
  else for (const key of done) db.run("DELETE FROM __kv WHERE name = ?", key);
  return { moved, kept };
}

/** The warnings for what a move left in a namespace's old cell. */
function keptWarnings(namespace: string, kept: KvKept): string[] {
  const where = `stay in the cell CellB kept the namespace in before (${celldKvCell(namespace)}), unread`;
  const listed = (keys: string[]) => keys.map((k) => JSON.stringify(k)).join(", ");
  const out: string[] = [];
  if (kept.large.length)
    out.push(
      `cellb: KV namespace "${namespace}": ${kept.large.length} value(s) over 64 KiB ` +
        `(${listed(kept.large)}) ${where}: workerd's KV service keeps such values on the ` +
        "node's disk, which a fleet node does not share.",
    );
  if (kept.names.length)
    out.push(
      `cellb: KV namespace "${namespace}": the key(s) ${listed(kept.names)} ${where}: ` +
        "workerd's KV refuses them as key names.",
    );
  return out;
}

/** Moves one namespace's celld cell into `target` (workerd's KV binding of that namespace). */
export async function migrateCelldKv(
  openSql: OpenCellSql,
  files: FilesApi,
  namespace: string,
  target: KvPut,
  o: { now?: number; log?: (message: string) => void } = {},
): Promise<number> {
  const cellKey = celldKvCell(namespace);
  if (!openSql.has?.(cellKey)) return 0;
  const db = openSql(cellKey);
  try {
    const blobDir = `/kv-blobs/${cellKey.slice(cellKey.indexOf("/") + 1)}`;
    const { moved, kept } = await moveKvRows(driverRows(db), target, {
      blobs: { files, dir: blobDir },
      now: o.now,
    });
    for (const warning of keptWarnings(namespace, kept)) (o.log ?? console.warn)(warning);
    // The moved values' blobs; a key kept in the cell keeps its own.
    if (!kept.names.length && (await files.exists(blobDir))) await files.remove(blobDir);
    return moved;
  } finally {
    db.close();
  }
}

interface QueueSend {
  send(body: unknown, options?: { contentType?: string; delaySeconds?: number }): Promise<unknown>;
}

/** Moves a celld queue cell's pending messages into `target`; the old rows go once all are sent. */
async function moveQueueRows(db: CellRows, target: QueueSend, now = Date.now()): Promise<number> {
  if (!tableExists(db, "__queue_messages")) return 0;
  const pending = "dlq_target IS NULL AND transfer_kind IS NULL AND purge_on_settle = 0";
  const rows = db.all(
    `SELECT body, content_type, visible_at FROM __queue_messages WHERE ${pending} ORDER BY seq`,
  );
  for (const [body, contentType, visibleAt] of rows) {
    const raw = bytesOf(body);
    const type = String(contentType);
    const value =
      type === "text"
        ? new TextDecoder().decode(raw)
        : type === "json"
          ? JSON.parse(new TextDecoder().decode(raw))
          : type === "v8"
            ? deserialize(raw)
            : raw;
    const delaySeconds = Math.max(0, Math.ceil((Number(visibleAt) - now) / 1000));
    await target.send(value, { contentType: type, ...(delaySeconds && { delaySeconds }) });
  }
  db.run(`DELETE FROM __queue_messages WHERE ${pending}`);
  return rows.length;
}

/** Moves one queue's celld cell's pending messages into `target` (a producer of that queue). */
export async function migrateCelldQueue(
  openSql: OpenCellSql,
  queue: string,
  target: QueueSend,
  now = Date.now(),
): Promise<number> {
  const cellKey = celldQueueCell(queue);
  if (!openSql.has?.(cellKey)) return 0;
  const db = openSql(cellKey);
  try {
    return await moveQueueRows(driverRows(db), target, now);
  } finally {
    db.close();
  }
}

/** The env of the classes below: where the moved data goes. */
export interface CelldCellsEnv {
  /** workerd's KV binding of a namespace, not waiting for the move (what it writes through). */
  kv?: (namespace: string) => KvPut;
  /** A producer of a queue, not waiting for the move (what it sends through). */
  queue?: (queue: string) => QueueSend;
  log?: (message: string) => void;
}

/**
 * One move at a time per cell: a call while one runs (another node's, routed to this cell's
 * owner) gets its outcome, so each node's call returns only once the data moved.
 */
function once<T>(moving: Map<string, Promise<T>>, key: string, move: () => Promise<T>): Promise<T> {
  let p = moving.get(key);
  if (!p) {
    p = move().finally(() => moving.delete(key));
    moving.set(key, p);
  }
  return p;
}

/**
 * The cell an older CellB kept a KV namespace in, as the runtime opens it in a bucket (storage
 * `__KvNamespace`, namespace key `cells:v1:kv:__KvNamespace`, name `<id>/0`): `moveKv` moves its
 * entries into workerd's KV service, inside the cell, under the bucket's ownership. Values over
 * workerd KV's inline limit stay (with a warning): workerd's service would keep them on the
 * node's own disk, which a fleet node keeps in memory.
 */
export class CelldKvCell extends DurableObject<CelldCellsEnv> {
  readonly #moving = new Map<string, Promise<number>>();
  moveKv(namespace: string): Promise<number> {
    return once(this.#moving, namespace, async () => {
      const target = this.env.kv?.(namespace);
      if (!target) throw new Error("no KV service to move the namespace into");
      const { moved, kept } = await moveKvRows(
        sqlRows(this.ctx.storage.sql as unknown as Sql),
        target,
        { maxBytes: WORKERD_KV_INLINE },
      );
      for (const warning of keptWarnings(namespace, kept)) (this.env.log ?? console.warn)(warning);
      return moved;
    });
  }
}

/**
 * The cell an older CellB kept a queue in, as the runtime opens it in a bucket (storage
 * `__Queue`, namespace key `cells:v1:queue:__Queue`, name the queue's): `moveQueue` sends its
 * pending messages to workerd's Queues service, inside the cell, under the bucket's ownership.
 */
export class CelldQueueCell extends DurableObject<CelldCellsEnv> {
  readonly #moving = new Map<string, Promise<number>>();
  moveQueue(queue: string): Promise<number> {
    return once(this.#moving, queue, () => {
      const target = this.env.queue?.(queue);
      if (!target) return Promise.reject(new Error("no Queues service to move the queue into"));
      return moveQueueRows(sqlRows(this.ctx.storage.sql as unknown as Sql), target);
    });
  }
}
