import type { FilesApi } from "@statewalker/webrun-files";
import { idFromName } from "../core/id.js";
import type { OpenCellSql, SyncSqlDriver } from "../ports.js";
import { deserialize } from "../v8/serialize.js";

/**
 * In workerd's storage format, moves the KV entries and queued messages that CellB kept in
 * celld's layout (as it still does in celld's format, where those cells are the live data and
 * nothing moves) into workerd's services, once, when a project first opens them:
 *
 * - a KV namespace was the cell `__KvNamespace/<idFromName("cells:v1:kv:__KvNamespace",
 *   "<id>/0")>`, rows in `__kv` (values over the inline limit in `<files>/kv-blobs/<cell id>/`);
 * - a queue was the cell `__Queue/<idFromName("cells:v1:queue:__Queue", "<queue>")>`, messages
 *   in `__queue_messages`.
 *
 * Each entry or message is written through the new binding (workerd's service then stores it
 * in its own format), and the old rows are deleted only once all of them were written: an
 * interrupted migration starts again at the next open, and a key written twice holds the same
 * value. A namespace or queue whose cell does not exist costs one `has` check. What does not
 * carry over: a KV entry's expiration less than 60 s away is written with 60 s (workerd's
 * minimum); a message's attempt count and timestamp start afresh, its remaining delay is kept,
 * and messages on their way to a dead-letter queue stay in the old cell.
 */

const KV_NS = "cells:v1:kv:__KvNamespace";
const QUEUE_NS = "cells:v1:queue:__Queue";

export const celldKvCell = (namespace: string) =>
  `__KvNamespace/${idFromName(KV_NS, `${namespace}/0`).toString()}`;
export const celldQueueCell = (queue: string) =>
  `__Queue/${idFromName(QUEUE_NS, queue).toString()}`;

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

const tableExists = (db: SyncSqlDriver, name: string) =>
  db.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [name]).rows.length > 0;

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

/** Moves one namespace's celld cell into `target` (workerd's KV binding of that namespace). */
export async function migrateCelldKv(
  openSql: OpenCellSql,
  files: FilesApi,
  namespace: string,
  target: KvPut,
  now = Date.now(),
): Promise<number> {
  const cellKey = celldKvCell(namespace);
  if (!openSql.has?.(cellKey)) return 0;
  const db = openSql(cellKey);
  try {
    if (!tableExists(db, "__kv")) return 0;
    const rows = db.exec(
      "SELECT name, value, blob_id, metadata, expires_at FROM __kv ORDER BY name",
      [],
    ).rows;
    const blobDir = `/kv-blobs/${cellKey.slice(cellKey.indexOf("/") + 1)}`;
    let moved = 0;
    for (const [name, value, blobId, metadata, expiresAt] of rows) {
      const at = expiresAt == null ? undefined : Number(expiresAt);
      if (at !== undefined && at <= now) continue; // expired: celld no longer shows it
      let bytes: Uint8Array;
      if (blobId != null) {
        const blob = await readAll(files, `${blobDir}/${blobId}`);
        if (!blob) throw new Error(`KV migration: blob ${blobId} of "${name}" is missing`);
        bytes = blob;
      } else bytes = value == null ? new Uint8Array() : bytesOf(value);
      await target.put(String(name), bytes, {
        ...(at !== undefined && {
          expiration: Math.max(Math.ceil(at / 1000), Math.ceil(now / 1000) + 60),
        }),
        ...(metadata != null && { metadata: JSON.parse(String(metadata)) }),
      });
      moved++;
    }
    db.exec("DELETE FROM __kv", []);
    if (await files.exists(blobDir)) await files.remove(blobDir);
    return moved;
  } finally {
    db.close();
  }
}

interface QueueSend {
  send(body: unknown, options?: { contentType?: string; delaySeconds?: number }): Promise<unknown>;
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
    if (!tableExists(db, "__queue_messages")) return 0;
    const pending = "dlq_target IS NULL AND transfer_kind IS NULL AND purge_on_settle = 0";
    const rows = db.exec(
      `SELECT body, content_type, visible_at FROM __queue_messages WHERE ${pending} ORDER BY seq`,
      [],
    ).rows;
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
    db.exec(`DELETE FROM __queue_messages WHERE ${pending}`, []);
    return rows.length;
  } finally {
    db.close();
  }
}
