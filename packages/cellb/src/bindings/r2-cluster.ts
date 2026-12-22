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
 *   the cell stops before the next object.
 * - A pass that got through every object marks the cell moved: later starts move nothing more,
 *   so what stayed is never written over what the Worker wrote (or deleted) since.
 *
 * What stays in celld's layout, named in a warning at each start: an object of a key workerd's
 * layout already holds with other bytes (that one is read), and one the bucket refuses to store
 * (S3's 2 KiB of user metadata, which workerd's record takes a little more of). Open multipart
 * uploads (`r2-uploads/<bucket>/`) are not carried over.
 */

/** Where CellB 0.30 kept R2 bucket `bucket`'s objects, in any bucket: celld's layout. */
const celldPrefix = (bucket: string) => `r2/${bucket}/`;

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

/** Whether `store` holds objects of R2 bucket `bucket` in celld's layout (one key listed). */
export async function holdsCelldR2(store: ObjectStore, bucket: string): Promise<boolean> {
  return (await store.list(celldPrefix(bucket), { limit: 1 })).length > 0;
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
      const { moved, kept } = await moveCelldR2(this.env.objects, this.env.services, bucket, {
        earlier,
        fence: async (key) => {
          await storage.put(AT, key);
          await storage.sync();
        },
      });
      if (!earlier) {
        await storage.put(MOVED, Date.now());
        await storage.sync();
      }
      for (const warning of keptWarnings(bucket, kept)) (this.env.log ?? console.warn)(warning);
      return moved;
    });
  }
}

/** The mover's marks: the move done, and the object it is moving. */
const MOVED = "moved";
const AT = "at";

/**
 * Moves R2 bucket `bucket`'s objects from celld's layout in `objects` into workerd's in
 * `services`; with `earlier`, only says what is left. `fence` runs before each object's move:
 * its failure stops the move.
 */
export async function moveCelldR2(
  objects: ObjectStore,
  services: ServicesBucket,
  bucket: string,
  o: { earlier: boolean; fence: (key: string) => Promise<void> },
): Promise<{ moved: number; kept: R2Kept }> {
  const from = celldPrefix(bucket);
  const into = `${services.prefix}r2/${encodeURIComponent(bucket)}/`;
  const kept: R2Kept = { both: [], refused: [], earlier: [] };
  const keys = await objects.list(from);
  if (o.earlier) {
    kept.earlier = keys.map((k) => k.slice(from.length));
    return { moved: 0, kept };
  }
  let moved = 0;
  for (const k of keys) {
    const key = k.slice(from.length);
    const old = await objects.get(k);
    if (!old) continue; // gone since it was listed
    await o.fence(key);
    const attrs = workerdAttrsOf(old);
    try {
      await services.store.put(into + key, old.body, { ifNoneMatch: "*" }, attrs);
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
  return { moved, kept };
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
  const attrs: ObjectAttributes = {};
  for (const f of HTTP) if (o.attrs?.[f] !== undefined) attrs[f] = o.attrs[f];
  const meta = o.attrs?.metadata ?? {};
  let env: { custom?: Record<string, string>; http?: { cacheExpiry?: unknown } } | undefined;
  try {
    const parsed = meta["celld-r2"] ? (JSON.parse(meta["celld-r2"]) as unknown) : undefined;
    if (typeof parsed === "object" && parsed !== null) env = parsed as typeof env;
  } catch {}
  if (!env) {
    const rest = Object.entries(meta).filter(([k]) => k !== "celld-r2");
    if (rest.length) attrs.metadata = Object.fromEntries(rest);
    return attrs;
  }
  const http: Record<string, unknown> = {};
  for (const f of HTTP) if (o.attrs?.[f]) http[f] = o.attrs[f];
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

/** The warnings of what stayed in celld's layout. */
function keptWarnings(bucket: string, kept: R2Kept): string[] {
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
  return out;
}
