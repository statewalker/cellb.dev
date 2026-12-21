import type { FilesApi } from "@statewalker/webrun-files";
import { DurableObject } from "../core/durable-object.js";
import { idFromName } from "../core/id.js";
import type { OpenCellSql, SyncSqlDriver } from "../ports.js";
import { deserialize } from "../v8/serialize.js";

/**
 * Moves the KV entries and queued messages that CellB kept in celld's layout (before it ran
 * workerd's own services) into workerd's services, when a project first opens them:
 *
 * - a KV namespace was the cell `__KvNamespace/<idFromName("cells:v1:kv:__KvNamespace",
 *   "<id>/0")>`, rows in `__kv` (values over the inline limit in `<files>/kv-blobs/<cell id>/`);
 * - a queue was the cell `__Queue/<idFromName("cells:v1:queue:__Queue", "<queue>")>`, messages
 *   in `__queue_messages`.
 *
 * Each entry or message is written through the new binding (workerd's service then stores it
 * in its own format), and leaves the old cell once it is written, in sets of up to `SET` rows
 * (each set durable before the next is written): a move that stops goes on, at the next try,
 * from the rows still there, and never writes a row twice but the last set's, should the
 * process die before that set's deletion was kept. What workerd's services cannot take stays in
 * the old cell, named in a warning, and the others move all the same:
 *
 * - a key workerd's KV refuses as a name ("", ".", "..", over 512 bytes);
 * - an entry or a message that cannot be read as CellB kept it (a value's file gone or cut
 *   short, metadata or a body that does not parse);
 * - one workerd's service refuses (`RefusedRow`: a 4xx answer but a timeout or a rate limit);
 * - where several nodes or threads share the store (a bucket, the LTX log the threads of
 *   `startProjectShards` share), a value over workerd KV's inline limit (64 KiB): workerd's KV
 *   service keeps such values as blobs in the files of the node or thread that wrote them;
 * - messages on their way to another queue (dead-letter, redrive) or purged while out with a
 *   consumer: they were not pending.
 *
 * Once a pass got through every row, the cell is marked moved (`__cellb_moved`): later opens
 * move nothing more, so what stayed is never written over what the Worker wrote since; they
 * name it again. Any other failure (the service down, a file that cannot be read) stops the
 * pass, and the bindings' calls fail until a later try finishes it (wrangler.ts). What does not
 * carry over: a KV entry's expiration less than 61 s away is written with 61 s (workerd's
 * minimum is 60), an expired one moves as its absence; a message's attempt count and timestamp
 * start afresh, its remaining delay is kept.
 *
 * In a data directory the cells are files of this node: `migrateCelldKv` and
 * `migrateCelldQueue` open them directly, once `has` found them (cheap: no cell opened). In a
 * bucket, or an LTX store (a FilesApi's LTX log, a browser's `ltx` directory), they are the
 * runtime's, a bucket's owned by one node at a time: the move runs inside the old cell
 * (`CelldKvCell.moveKv`, `CelldQueueCell.moveQueue`), opened through the runtime once the
 * store's own listing found it (`CellStorage.holds`, `OpenCellSql.holds`: opening a cell only to
 * look would create it).
 */

const KV_NS = "cells:v1:kv:__KvNamespace";
const QUEUE_NS = "cells:v1:queue:__Queue";

export const celldKvCell = (namespace: string) =>
  `__KvNamespace/${idFromName(KV_NS, `${namespace}/0`).toString()}`;
export const celldQueueCell = (queue: string) =>
  `__Queue/${idFromName(QUEUE_NS, queue).toString()}`;

/** Where CellB kept a KV cell's values over celld's inline limit, in the project's files. */
const kvBlobDir = (cellId: string) => `/kv-blobs/${cellId}`;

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

/** The text a table was created with (its columns), or undefined when there is none. */
const tableSql = (db: CellRows, name: string): string | undefined => {
  const row = db.all("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", name)[0];
  return row ? String(row[0] ?? "") : undefined;
};

const bytesOf = (v: unknown) => (v instanceof Uint8Array ? v : new Uint8Array(v as ArrayBuffer));
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * A row workerd's service refuses to store (a 4xx answer, but a timeout or a rate limit): it
 * stays in the old cell, named with the service's answer, and the other rows move.
 */
export class RefusedRow extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RefusedRow";
  }
}
const refused = (e: unknown) =>
  e instanceof RefusedRow || (e instanceof Error && e.name === "RefusedRow");

/**
 * The table a finished move leaves in the old cell, a row per service: once a pass got through
 * every row, what stayed (rows workerd cannot take) is never moved, over what the Worker wrote
 * since.
 */
const MOVED = "__cellb_moved";
const movedBefore = (db: CellRows, service: string) =>
  tableSql(db, MOVED) !== undefined &&
  db.all(`SELECT 1 FROM ${MOVED} WHERE service = ?`, service).length > 0;
function markMoved(db: CellRows, service: string): void {
  db.run(`CREATE TABLE IF NOT EXISTS ${MOVED} (service TEXT PRIMARY KEY, at INTEGER NOT NULL)`);
  db.run(`INSERT OR REPLACE INTO ${MOVED} (service, at) VALUES (?, ?)`, service, Date.now());
}

/** How many moved rows leave the old cell at once (one durable commit each, on a bucket). */
const SET = 64;

/**
 * The rows that moved, deleted from the old cell a set at a time (and their files after them):
 * `flush` before a pass returns or throws, so what is left is what has not moved.
 */
class MovedRows {
  #rows: { key: unknown; file?: string }[] = [];
  constructor(
    private readonly db: CellRows,
    private readonly table: string,
    private readonly column: string,
    private readonly after: {
      files?: FilesApi;
      /** Makes the deletions durable (a cell the runtime opened: `ctx.storage.sync()`). */
      durable?: () => Promise<void>;
    },
  ) {}
  async add(key: unknown, file?: string): Promise<void> {
    this.#rows.push({ key, ...(file !== undefined && { file }) });
    if (this.#rows.length >= SET) await this.flush();
  }
  async flush(): Promise<void> {
    const rows = this.#rows;
    if (!rows.length) return;
    this.#rows = [];
    this.db.run(
      `DELETE FROM ${this.table} WHERE ${this.column} IN (${rows.map(() => "?").join(", ")})`,
      ...rows.map((r) => r.key),
    );
    await this.after.durable?.();
    const files = this.after.files;
    if (files) for (const r of rows) if (r.file !== undefined) await files.remove(r.file);
  }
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
  durable?: () => Promise<void>;
}

/** What a move left in the old cell, and why. */
interface KvKept {
  /** Keys workerd's KV refuses as names. */
  names: string[];
  /** Values over workerd KV's inline limit (`maxBytes`, on a bucket). */
  large: string[];
  /** Entries that cannot be read as CellB kept them: key and reason. */
  unreadable: [string, string][];
  /** Entries workerd's KV service refused: key and its answer. */
  refused: [string, string][];
  /** What an earlier move left (this pass moved nothing). */
  earlier: string[];
}

const MAX_KEY = 512;
const utf8Length = (s: string) => new TextEncoder().encode(s).byteLength;
/** kv.c++'s validateKeyName: names workerd's KV refuses (celld's KV took "." and ".."). */
const refusedKeyName = (key: string) =>
  key === "" || key === "." || key === ".." || utf8Length(key) > MAX_KEY;

/** A value's file, read whole; why not when it cannot be. */
async function readBlob(
  files: FilesApi,
  path: string,
  size: number,
): Promise<Uint8Array | { why: string }> {
  const stats = await files.stats(path);
  if (stats?.kind !== "file") return { why: `its value's file ${path} is gone` };
  const chunks: Uint8Array[] = [];
  for await (const c of files.read(path)) chunks.push(c);
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  if (out.byteLength !== size)
    return { why: `its value's file holds ${out.byteLength} of its ${size} bytes` };
  return out;
}

/**
 * Moves a celld KV cell's entries into `target`: how many moved, and what stays in the cell.
 * Each moved (or expired) row leaves the cell with its value's file; once every row was looked
 * at, the cell is marked moved, and a later call moves nothing (it names what stayed).
 */
async function moveKvRows(
  db: CellRows,
  target: KvPut,
  o: KvMove = {},
): Promise<{ moved: number; kept: KvKept }> {
  const kept: KvKept = { names: [], large: [], unreadable: [], refused: [], earlier: [] };
  const table = tableSql(db, "__kv");
  if (table === undefined) return { moved: 0, kept };
  if (movedBefore(db, "KVNamespace")) {
    kept.earlier = db.all("SELECT name FROM __kv ORDER BY name").map(([name]) => String(name));
    return { moved: 0, kept };
  }
  const clock = () => o.now ?? Date.now();
  // Inline KV shipped before `blob_id` and `size` (celld's KV added them when it opened a cell).
  const blobColumn = /\bblob_id\b/.test(table) ? "blob_id" : "NULL";
  const sizeColumn = /\bsize\b/.test(table) ? "size" : "LENGTH(value)";
  const rows = db.all(
    `SELECT name, value, ${blobColumn}, ${sizeColumn}, metadata, expires_at FROM __kv ORDER BY name`,
  );
  const blobs = o.blobs;
  const fileOf = (blobId: unknown) =>
    blobId != null && blobs ? `${blobs.dir}/${String(blobId)}` : undefined;
  const done = new MovedRows(db, "__kv", "name", { files: blobs?.files, durable: o.durable });
  let moved = 0;
  try {
    for (const [name, value, blobId, size, metadata, expiresAt] of rows) {
      const key = String(name);
      const at = expiresAt == null ? undefined : Number(expiresAt);
      if (at !== undefined && at <= clock()) {
        await done.add(name, fileOf(blobId)); // expired: celld no longer shows it
        continue;
      }
      if (refusedKeyName(key)) {
        kept.names.push(key);
        continue;
      }
      const inline = value == null ? new Uint8Array() : bytesOf(value);
      if (o.maxBytes !== undefined && (blobId != null || inline.byteLength > o.maxBytes)) {
        kept.large.push(key);
        continue;
      }
      let meta: unknown;
      if (metadata != null)
        try {
          meta = JSON.parse(String(metadata));
        } catch {
          kept.unreadable.push([key, "its metadata is not JSON"]);
          continue;
        }
      let bytes = inline;
      if (blobId != null) {
        if (!blobs) {
          kept.unreadable.push([key, "its value's file is not here"]);
          continue;
        }
        const blob = await readBlob(blobs.files, `${blobs.dir}/${String(blobId)}`, Number(size));
        if (!(blob instanceof Uint8Array)) {
          kept.unreadable.push([key, blob.why]);
          continue;
        }
        bytes = blob;
      }
      try {
        await target.put(key, bytes, {
          ...(at !== undefined && {
            expiration: Math.max(Math.ceil(at / 1000), Math.ceil(clock() / 1000) + 61),
          }),
          ...(metadata != null && { metadata: meta }),
        });
      } catch (e) {
        if (!refused(e)) throw e;
        kept.refused.push([key, messageOf(e)]);
        continue;
      }
      await done.add(name, fileOf(blobId));
      moved++;
    }
  } finally {
    await done.flush();
  }
  markMoved(db, "KVNamespace");
  await o.durable?.();
  // Once no entry left in the cell has a file, the files left are no entry's.
  if (
    blobs &&
    (blobColumn === "NULL" ||
      !db.all("SELECT 1 FROM __kv WHERE blob_id IS NOT NULL LIMIT 1").length) &&
    (await blobs.files.exists(blobs.dir))
  )
    await blobs.files.remove(blobs.dir);
  return { moved, kept };
}

/** Names, quoted (the first 20 of them, and how many there are). */
const listed = (names: readonly string[]) =>
  names
    .slice(0, 20)
    .map((k) => JSON.stringify(k))
    .join(", ") + (names.length > 20 ? `, … (${names.length} in all)` : "");
const why = (rows: readonly [string, string][]) =>
  rows.map(([k, reason]) => `${JSON.stringify(k)}: ${reason}`).join("; ");

/** The warnings for what a move left in a namespace's old cell: one per reason. */
function keptWarnings(namespace: string, kept: KvKept): string[] {
  const head = `cellb: KV namespace "${namespace}": the key(s)`;
  const where = `stay in the cell CellB kept the namespace in before (${celldKvCell(namespace)}), unread`;
  const out: string[] = [];
  const keys = (rows: [string, string][]) => rows.map(([k]) => k);
  if (kept.large.length)
    out.push(
      `${head} ${listed(kept.large)} ${where}: their values are over 64 KiB, which workerd's KV ` +
        "service keeps on the node's own disk, and the nodes of a bucket do not share it.",
    );
  if (kept.names.length)
    out.push(`${head} ${listed(kept.names)} ${where}: workerd's KV refuses them as key names.`);
  if (kept.unreadable.length)
    out.push(
      `${head} ${listed(keys(kept.unreadable))} ${where}: they cannot be read as CellB kept ` +
        `them (${why(kept.unreadable)}).`,
    );
  if (kept.refused.length)
    out.push(
      `${head} ${listed(keys(kept.refused))} ${where}: workerd's KV service refuses them ` +
        `(${why(kept.refused)}).`,
    );
  if (kept.earlier.length)
    out.push(
      `${head} ${listed(kept.earlier)} ${where}: the move of the namespace left them there, and ` +
        "never moves them later, over what the Worker wrote since.",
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
    const { moved, kept } = await moveKvRows(driverRows(db), target, {
      blobs: { files, dir: kvBlobDir(cellKey.slice(cellKey.indexOf("/") + 1)) },
      now: o.now,
    });
    for (const warning of keptWarnings(namespace, kept)) (o.log ?? console.warn)(warning);
    return moved;
  } finally {
    db.close();
  }
}

interface QueueSend {
  send(body: unknown, options?: { contentType?: string; delaySeconds?: number }): Promise<unknown>;
}

/** What a queue's move left in the old cell, and why. */
interface QueueKept {
  /** Messages that cannot be read as CellB kept them: id and reason. */
  unreadable: [string, string][];
  /** Messages workerd's Queues service refused: id and its answer. */
  refused: [string, string][];
  /** Messages on their way to another queue, or purged while out with a consumer. */
  elsewhere: string[];
  /** What an earlier move left (this pass moved nothing). */
  earlier: string[];
}

/** A message's body as celld kept it (`content_type`: text, json, v8, bytes), or why not. */
function bodyOf(raw: Uint8Array, type: string): { value: unknown } | { why: string } {
  try {
    const value =
      type === "text"
        ? new TextDecoder().decode(raw)
        : type === "json"
          ? JSON.parse(new TextDecoder().decode(raw))
          : type === "v8"
            ? deserialize(raw)
            : type === "bytes"
              ? raw
              : undefined;
    if (type !== "text" && type !== "json" && type !== "v8" && type !== "bytes")
      return { why: `its content type ${JSON.stringify(type)} is not one Queues knows` };
    if (value === undefined) return { why: "its body is undefined" };
    return { value };
  } catch (e) {
    return { why: `its ${type} body does not parse: ${messageOf(e)}` };
  }
}

/**
 * Moves a celld queue cell's pending messages into `target`: how many moved, and what stays.
 * Each sent message leaves the cell; once every message was looked at, the cell is marked moved.
 */
async function moveQueueRows(
  db: CellRows,
  target: QueueSend,
  o: { now?: number; durable?: () => Promise<void> } = {},
): Promise<{ moved: number; kept: QueueKept }> {
  const kept: QueueKept = { unreadable: [], refused: [], elsewhere: [], earlier: [] };
  if (tableSql(db, "__queue_messages") === undefined) return { moved: 0, kept };
  if (movedBefore(db, "QueueShard")) {
    kept.earlier = db.all("SELECT id FROM __queue_messages ORDER BY seq").map(([id]) => String(id));
    return { moved: 0, kept };
  }
  const now = o.now ?? Date.now();
  const rows = db.all(
    `SELECT seq, id, body, content_type, visible_at,
            dlq_target IS NULL AND transfer_kind IS NULL AND purge_on_settle = 0
       FROM __queue_messages ORDER BY seq`,
  );
  const done = new MovedRows(db, "__queue_messages", "seq", { durable: o.durable });
  let moved = 0;
  try {
    for (const [seq, id, body, contentType, visibleAt, pending] of rows) {
      const name = String(id);
      if (!Number(pending)) {
        kept.elsewhere.push(name);
        continue;
      }
      const type = String(contentType);
      const read = bodyOf(bytesOf(body), type);
      if ("why" in read) {
        kept.unreadable.push([name, read.why]);
        continue;
      }
      const delaySeconds = Math.max(0, Math.ceil((Number(visibleAt) - now) / 1000));
      try {
        await target.send(read.value, { contentType: type, ...(delaySeconds && { delaySeconds }) });
      } catch (e) {
        if (!refused(e)) throw e;
        kept.refused.push([name, messageOf(e)]);
        continue;
      }
      await done.add(seq);
      moved++;
    }
  } finally {
    await done.flush();
  }
  markMoved(db, "QueueShard");
  await o.durable?.();
  return { moved, kept };
}

/** The warnings for what a move left in a queue's old cell: one per reason. */
function queueKeptWarnings(queue: string, kept: QueueKept): string[] {
  const head = `cellb: queue "${queue}": the message(s)`;
  const where = `stay in the cell CellB kept the queue in before (${celldQueueCell(queue)}), undelivered`;
  const ids = (rows: [string, string][]) => rows.map(([k]) => k);
  const out: string[] = [];
  if (kept.unreadable.length)
    out.push(
      `${head} ${listed(ids(kept.unreadable))} ${where}: they cannot be read as CellB kept them ` +
        `(${why(kept.unreadable)}).`,
    );
  if (kept.refused.length)
    out.push(
      `${head} ${listed(ids(kept.refused))} ${where}: workerd's Queues service refuses them ` +
        `(${why(kept.refused)}).`,
    );
  if (kept.elsewhere.length)
    out.push(
      `${head} ${listed(kept.elsewhere)} ${where}: they were on their way to a dead-letter queue ` +
        "(or redriven from one), or purged while out with a consumer, which workerd's Queues " +
        "service takes no message in.",
    );
  if (kept.earlier.length)
    out.push(
      `${head} ${listed(kept.earlier)} ${where}: the move of the queue left them there, and ` +
        "never moves them later.",
    );
  return out;
}

/** Moves one queue's celld cell's pending messages into `target` (a producer of that queue). */
export async function migrateCelldQueue(
  openSql: OpenCellSql,
  queue: string,
  target: QueueSend,
  o: { now?: number; log?: (message: string) => void } = {},
): Promise<number> {
  const cellKey = celldQueueCell(queue);
  if (!openSql.has?.(cellKey)) return 0;
  const db = openSql(cellKey);
  try {
    const { moved, kept } = await moveQueueRows(driverRows(db), target, { now: o.now });
    for (const warning of queueKeptWarnings(queue, kept)) (o.log ?? console.warn)(warning);
    return moved;
  } finally {
    db.close();
  }
}

/** The env of the classes below: where the moved data goes. */
export interface CelldCellsEnv {
  /** workerd's KV binding of a namespace, not waiting for the move (what it writes through). */
  kv?: (namespace: string) => KvPut;
  /** The project's files, where CellB kept values over celld's inline limit (`kv-blobs/`). */
  files?: FilesApi;
  /**
   * Only the values workerd's KV keeps in its object (up to 64 KiB) move: on a store several
   * nodes or threads share, workerd's KV keeps larger ones in the files of the one that wrote
   * them, which the others do not read; they stay in the old cell, with a warning.
   */
  inlineOnly?: boolean;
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
 * entries into workerd's KV service, inside the cell, under the bucket's ownership, each set of
 * moved rows deleted durably before the next is written. With `inlineOnly`, values over workerd
 * KV's inline limit stay (with a warning).
 */
export class CelldKvCell extends DurableObject<CelldCellsEnv> {
  readonly #moving = new Map<string, Promise<number>>();
  moveKv(namespace: string): Promise<number> {
    return once(this.#moving, namespace, async () => {
      const target = this.env.kv?.(namespace);
      if (!target) throw new Error("no KV service to move the namespace into");
      const files = this.env.files;
      const { moved, kept } = await moveKvRows(
        sqlRows(this.ctx.storage.sql as unknown as Sql),
        target,
        {
          ...(this.env.inlineOnly && { maxBytes: WORKERD_KV_INLINE }),
          ...(files && { blobs: { files, dir: kvBlobDir(this.ctx.id.toString()) } }),
          durable: () => this.ctx.storage.sync(),
        },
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
    return once(this.#moving, queue, async () => {
      const target = this.env.queue?.(queue);
      if (!target) throw new Error("no Queues service to move the queue into");
      const { moved, kept } = await moveQueueRows(
        sqlRows(this.ctx.storage.sql as unknown as Sql),
        target,
        { durable: () => this.ctx.storage.sync() },
      );
      for (const warning of queueKeptWarnings(queue, kept)) (this.env.log ?? console.warn)(warning);
      return moved;
    });
  }
}
