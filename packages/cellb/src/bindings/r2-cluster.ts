import {
  type ObjectAttributes,
  type ObjectStore,
  ObjectStoreRefusal,
  PreconditionFailedError,
  type StoredObject,
} from "../bucket/object-store.js";
import { DurableObject } from "../core/durable-object.js";
import type { ServicesBucket } from "../ports.js";
import { ObjectStoreBucket } from "./cluster-bucket.js";
import { r2EngineOver, type WorkerdR2 } from "./r2-workerd.js";
import { once, readyGate } from "./ready-gate.js";

/**
 * R2 on a workerd cluster's bucket, as workerd v1.20261217.1 runs a project's `r2_buckets` when
 * it joins a cluster (cli/project.rs `r2_services`): workerd's R2 engine (r2.js) over a `bucket`
 * service of path `r2` in the cluster's bucket, so an object of R2 bucket `b` is the bucket's
 * object `v1/services/r2/<encodeURIComponent(b)>/<key>`, which every node reads, workerd's too
 * (cluster-bucket.ts).
 *
 * CellB 0.30 kept R2 objects in celld's layout in any bucket (`r2/<bucket>/<key>`, the record
 * `celld-r2`: r2-celld.ts). In a workerd cluster's bucket they move into workerd's layout when a
 * project binding the bucket first starts:
 *
 * - Each node lists `r2/<bucket>/` (one key: nothing is created) and, when it holds anything,
 *   holds the binding's calls until the move is done (`movingR2`); while it fails they fail
 *   with the reason, and a later call tries again. So no call reads the bucket half moved.
 * - One object moves them, the cell `__R2Move/<idFromName(bucket)>` (uniqueKey `CellbR2Move`,
 *   of no script: workerd-format.ts), owned by one node at a time under the bucket's leases; a
 *   call while it moves (another node's, routed to the owner) gets that move's outcome.
 * - Each object is written into workerd's layout only if the key is free there (`If-None-Match:
 *   *`), then deleted from celld's: a move that stops goes on from what is left, and never
 *   writes over an object workerd's layout holds. Before each, the mover commits a write of its
 *   own (`ctx.storage.sync()`, which a node whose lease lapsed cannot make), so a node that lost
 *   the cell stops before the next object; and it writes the object only while its node's lease
 *   holds (`authorized`, which stops short of the lease's end by the margin workerd keeps), checked
 *   again once the write is in: a node that stalled past its lease between the two sends nothing,
 *   and one whose lease lapsed during the write leaves the object in celld's layout too, for the
 *   next owner to find in both and delete there (statewalker/cellb.dev#542). Only a write that
 *   takes longer than that margin to reach the bucket can land after another node took over.
 * - A pass that got through every object marks the cell moved: later starts move nothing more,
 *   so what stayed is never written over what the Worker wrote (or deleted) since.
 *
 * What stays in celld's layout, named in a warning at each start: an object of a key workerd's
 * layout already holds with other bytes (that one is read), and one the bucket refuses to store
 * (S3's 2 KiB of user metadata, which workerd's record takes a little more of).
 *
 * The multipart uploads CellB 0.30 left open (`r2-uploads/<bucket>/<uploadId>/`) are aborted once
 * the objects moved, each named in a warning: workerd's engine knows none of them (on S3 an
 * upload's ID is S3's own), so none could be completed or listed again. As R2 aborts an upload
 * left open (after 7 days) and workerd's local store one left a day, its parts are removed.
 *
 * An object moves whole (read, then written: the binding itself reads objects whole in this
 * layout, cluster-bucket.ts); a copy made by the store itself (S3's `CopyObject`) is not used, as
 * its write is not known to be conditional on every store.
 */

/** Where CellB 0.30 kept R2 bucket `bucket`'s objects, in any bucket: celld's layout. */
const celldPrefix = (bucket: string) => `r2/${bucket}/`;
/** Where CellB 0.30 kept the open multipart uploads of R2 bucket `bucket` (r2-celld.ts). */
const celldUploads = (bucket: string) => `r2-uploads/${bucket}/`;

const engines = new WeakMap<ObjectStore, Map<string, WorkerdR2<ObjectStoreBucket>>>();

/**
 * workerd's R2 engine over a cluster's bucket: its `bucket` service of path `r2` in `services`
 * (one per directory, which every binding over it shares).
 */
export function clusterR2(services: ServicesBucket): WorkerdR2<ObjectStoreBucket> {
  let byPrefix = engines.get(services.store);
  if (!byPrefix) {
    byPrefix = new Map();
    engines.set(services.store, byPrefix);
  }
  const prefix = `${services.prefix}r2/`;
  let engine = byPrefix.get(prefix);
  if (!engine) {
    engine = r2EngineOver(new ObjectStoreBucket(services.store, prefix));
    byPrefix.set(prefix, engine);
  }
  return engine;
}

/**
 * Whether `store` holds objects, or open multipart uploads, of R2 bucket `bucket` in celld's
 * layout (one key listed of each).
 */
export async function holdsCelldR2(store: ObjectStore, bucket: string): Promise<boolean> {
  return (
    (await store.list(celldPrefix(bucket), { limit: 1 })).length > 0 ||
    (await store.list(celldUploads(bucket), { limit: 1 })).length > 0
  );
}

/**
 * `engine`, its calls held until `move` succeeds (while it fails they fail with its error, and
 * a call `RETRY_MOVE_MS` after tries it again: ready-gate.ts).
 */
export function movingR2<S extends ObjectStoreBucket>(
  engine: WorkerdR2<S>,
  move: () => Promise<unknown>,
): WorkerdR2<S> {
  const gate = readyGate();
  gate.waitUntilDone(move);
  return {
    store: engine.store,
    async call(bucket, request) {
      await gate.ready();
      return engine.call(bucket, request);
    },
  };
}

/** The env of `CelldR2Move`. */
export interface CelldR2MoveEnv {
  /** The bucket CellB 0.30 kept the objects in, in celld's layout. */
  objects: ObjectStore;
  /** Where workerd's cluster keeps its services' objects: R2's below `<prefix>r2/`. */
  services: ServicesBucket;
  log?: (message: string) => void;
  /** Whether this node's lease holds now (`CellStorage.authorized`): checked around each write. */
  authorized?: () => boolean;
}

/** A multipart upload CellB 0.30 left open in celld's layout, aborted by the move. */
export interface R2AbortedUpload {
  uploadId: string;
  /** The key it was of, when its record (`upload.json`) was still there. */
  key?: string;
}

/** What a move left in celld's layout, and why. */
export interface R2Kept {
  /** Keys workerd's layout holds another object of. */
  both: string[];
  /** Objects the bucket refused to store there: key and its answer. */
  refused: [string, string][];
  /** What an earlier move left (this one moved nothing). */
  earlier: string[];
}

/**
 * The move of an R2 bucket's objects from celld's layout into workerd's, one cell per R2 bucket
 * (`idFromName(<bucket>)`), under the bucket's ownership.
 */
export class CelldR2Move extends DurableObject<CelldR2MoveEnv> {
  readonly #moving = new Map<string, Promise<number>>();
  moveR2(bucket: string): Promise<number> {
    return once(this.#moving, bucket, async () => {
      const storage = this.ctx.storage;
      const earlier = (await storage.get(MOVED)) !== undefined;
      const { moved, kept, aborted } = await moveCelldR2(
        this.env.objects,
        this.env.services,
        bucket,
        {
          earlier,
          fence: async (key) => {
            await storage.put(AT, key);
            await storage.sync();
          },
          authorized: this.env.authorized,
        },
      );
      if (!earlier) {
        await storage.put(MOVED, Date.now());
        await storage.sync();
      }
      for (const warning of keptWarnings(bucket, kept, aborted))
        (this.env.log ?? console.warn)(warning);
      return moved;
    });
  }
}

/** The mover's marks: the move done, and the object it is moving. */
const MOVED = "moved";
const AT = "at";

/**
 * Moves R2 bucket `bucket`'s objects from celld's layout in `objects` into workerd's in
 * `services`, then aborts the multipart uploads left open there; with `earlier`, only says what
 * is left (and aborts the uploads). `fence` runs before each object's move: its failure stops the
 * move; so does `authorized` answering false before an object's write or after it (the object
 * then stays in celld's layout too).
 */
export async function moveCelldR2(
  objects: ObjectStore,
  services: ServicesBucket,
  bucket: string,
  o: {
    earlier: boolean;
    fence: (key: string) => Promise<void>;
    authorized?: () => boolean;
  },
): Promise<{ moved: number; kept: R2Kept; aborted: R2AbortedUpload[] }> {
  const from = celldPrefix(bucket);
  const into = `${services.prefix}r2/${encodeURIComponent(bucket)}/`;
  const kept: R2Kept = { both: [], refused: [], earlier: [] };
  const keys = await objects.list(from);
  if (o.earlier) {
    kept.earlier = keys.map((k) => k.slice(from.length));
    return { moved: 0, kept, aborted: await abortCelldUploads(objects, bucket) };
  }
  const leased = (key: string, when: string) => {
    if (o.authorized && !o.authorized())
      throw new Error(`R2 bucket "${bucket}": this node's lease lapsed ${when} "${key}" moved`);
  };
  let moved = 0;
  for (const k of keys) {
    const key = k.slice(from.length);
    const old = await objects.get(k);
    if (!old) continue; // gone since it was listed
    await o.fence(key);
    const attrs = workerdAttrsOf(old);
    try {
      leased(key, "before");
      await services.store.put(into + key, old.body, { ifNoneMatch: "*" }, attrs);
      // Written while another node may own the move: kept in celld's layout as well, which
      // the next owner finds in both and deletes there.
      leased(key, "while");
    } catch (e) {
      if (refusal(e)) {
        kept.refused.push([key, (e as Error).message]);
        continue;
      }
      if (!(e instanceof PreconditionFailedError)) throw e;
      // Written by a move that stopped before it deleted the old one, else another object.
      const there = await services.store.get(into + key);
      if (!there || !sameObject(there, old.body, attrs)) {
        kept.both.push(key);
        continue;
      }
    }
    await objects.delete(k);
    moved++;
  }
  return { moved, kept, aborted: await abortCelldUploads(objects, bucket) };
}

/**
 * Aborts the multipart uploads CellB 0.30 left open in celld's layout: each upload's parts, then
 * its record (`upload.json`, which names its key), so a pass cut short leaves what names it.
 */
async function abortCelldUploads(objects: ObjectStore, bucket: string): Promise<R2AbortedUpload[]> {
  const at = celldUploads(bucket);
  const files = new Map<string, string[]>();
  for (const k of await objects.list(at)) {
    const rest = k.slice(at.length);
    const slash = rest.indexOf("/");
    const id = slash < 0 ? rest : rest.slice(0, slash);
    files.set(id, [...(files.get(id) ?? []), k]);
  }
  const aborted: R2AbortedUpload[] = [];
  for (const [uploadId, keys] of files) {
    const record = `${at}${uploadId}/upload.json`;
    let key: string | undefined;
    try {
      const raw = (await objects.get(record))?.body;
      const parsed = raw ? (JSON.parse(new TextDecoder().decode(raw)) as unknown) : undefined;
      const k = (parsed as { key?: unknown } | undefined)?.key;
      if (typeof k === "string") key = k;
    } catch {}
    for (const k of keys) if (k !== record) await objects.delete(k);
    if (keys.includes(record)) await objects.delete(record);
    aborted.push(key === undefined ? { uploadId } : { uploadId, key });
  }
  return aborted;
}

/** A store's refusal to keep an object (a 4xx, but a timeout or a rate limit): it stays. */
const refusal = (e: unknown) =>
  e instanceof ObjectStoreRefusal &&
  e.status >= 400 &&
  e.status < 500 &&
  e.status !== 408 &&
  e.status !== 429;

type HttpField =
  | "contentType"
  | "contentLanguage"
  | "contentDisposition"
  | "contentEncoding"
  | "cacheControl";
/** r2.js's order of the content fields. */
const HTTP: HttpField[] = [
  "contentType",
  "contentLanguage",
  "contentDisposition",
  "contentEncoding",
  "cacheControl",
];

/** serde_json's (and r2.js's) JSON escaped to ASCII: every non-ASCII UTF-16 unit as \uXXXX. */
const asciiJson = (v: unknown) =>
  JSON.stringify(v).replace(
    /[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/**
 * An object of celld's layout as workerd's r2.js keeps it, read alike: the content headers as
 * they are, and celld's record `celld-r2` (customMetadata, cacheExpiry, storage class) as r2.js's
 * `workerd-r2`, its upload time the object's (celld's reader's). Its MD5 is the etag in both.
 * An object without celld's record keeps its user metadata, its customMetadata in both.
 */
function workerdAttrsOf(o: StoredObject): ObjectAttributes {
  const meta = o.attrs?.metadata ?? {};
  let env: { custom?: Record<string, string>; http?: { cacheExpiry?: unknown } } | undefined;
  try {
    const parsed = meta["celld-r2"] ? (JSON.parse(meta["celld-r2"]) as unknown) : undefined;
    if (typeof parsed === "object" && parsed !== null) env = parsed as typeof env;
  } catch {}
  // CellB 0.29 made its writes with fetch's `cache: "no-store"`, for which fetch adds
  // `Cache-Control: no-cache` to a request without one, and S3 kept it as the object's: a
  // `no-cache` that celld's record (which names every content header the writer gave) does not
  // name is that one, and is not the object's (statewalker/cellb.dev#542).
  const stray =
    typeof env?.http === "object" &&
    env.http !== null &&
    !("cacheControl" in env.http) &&
    o.attrs?.cacheControl === "no-cache";
  const given = (f: HttpField) => !(stray && f === "cacheControl");
  const attrs: ObjectAttributes = {};
  for (const f of HTTP) if (o.attrs?.[f] !== undefined && given(f)) attrs[f] = o.attrs[f];
  if (!env) {
    const rest = Object.entries(meta).filter(([k]) => k !== "celld-r2");
    if (rest.length) attrs.metadata = Object.fromEntries(rest);
    return attrs;
  }
  const http: Record<string, unknown> = {};
  for (const f of HTTP) if (o.attrs?.[f] && given(f)) http[f] = o.attrs[f];
  if (typeof env.http?.cacheExpiry === "number") http.cacheExpiry = env.http.cacheExpiry;
  const record: Record<string, unknown> = {
    custom: env.custom ?? {},
    http,
    checksums: {},
    storageClass: (env as { storageClass?: string }).storageClass || "Standard",
  };
  // Without the store's time, r2.js reads the object's own.
  if (o.modifiedMs !== undefined) record.uploaded = o.modifiedMs;
  attrs.metadata = { "workerd-r2": asciiJson(record) };
  return attrs;
}

/** Whether `there` is what a move writes of these bytes and attributes. */
function sameObject(there: StoredObject, body: Uint8Array, attrs: ObjectAttributes): boolean {
  if (there.body.byteLength !== body.byteLength) return false;
  for (let i = 0; i < body.byteLength; i++) if (there.body[i] !== body[i]) return false;
  const a = there.attrs ?? {};
  for (const f of HTTP) if (a[f] !== attrs[f]) return false;
  const m = a.metadata ?? {};
  const n = attrs.metadata ?? {};
  const keys = Object.keys(n);
  return Object.keys(m).length === keys.length && keys.every((k) => m[k] === n[k]);
}

/** The warnings of what stayed in celld's layout, and of the uploads aborted. */
function keptWarnings(bucket: string, kept: R2Kept, aborted: R2AbortedUpload[]): string[] {
  const names = (keys: string[]) => keys.map((k) => JSON.stringify(k)).join(", ");
  const at = celldPrefix(bucket);
  const out: string[] = [];
  if (kept.both.length)
    out.push(
      `cellb: R2 bucket "${bucket}": the object(s) ${names(kept.both)} stay where CellB kept ` +
        `them (${at}), as workerd's layout holds another object of each key, which is the one ` +
        `read`,
    );
  if (kept.refused.length)
    out.push(
      `cellb: R2 bucket "${bucket}": the object(s) ${names(kept.refused.map(([k]) => k))} stay ` +
        `where CellB kept them (${at}), unread: the bucket refused them in workerd's layout ` +
        `(${kept.refused.map(([k, why]) => `${JSON.stringify(k)}: ${why}`).join("; ")})`,
    );
  if (kept.earlier.length)
    out.push(
      `cellb: R2 bucket "${bucket}": the object(s) ${names(kept.earlier)} stay where CellB ` +
        `kept them (${at}), unread: its move into workerd's layout is done, and does not write ` +
        `them over what the Worker wrote since`,
    );
  if (aborted.length)
    out.push(
      `cellb: R2 bucket "${bucket}": the multipart upload(s) ` +
        `${aborted.map((u) => (u.key === undefined ? u.uploadId : `${u.uploadId} (of ${JSON.stringify(u.key)})`)).join(", ")} ` +
        `CellB 0.30 left open (${celldUploads(bucket)}) are aborted: workerd's layout cannot ` +
        `continue them; begin them again`,
    );
  return out;
}
