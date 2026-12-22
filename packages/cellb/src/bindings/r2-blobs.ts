import { md5 } from "@noble/hashes/legacy.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import type { FilesApi } from "@statewalker/webrun-files";
import { type Locked, storeLock } from "./store-lock.js";

/**
 * workerd's `bucket` service without a cluster, as `workerd serve` gives its R2 Worker
 * (`r2.js`) as `BLOBS`: services/bucket.rs (the small S3-like HTTP API) over
 * services/bucket/local.rs (its local store), ported from workerd v1.20261217.1 to a
 * FilesApi, so the files it keeps are the ones `workerd serve --data-dir` keeps, byte for byte
 * (only the random ids and the clock differ):
 *
 * - `objects/<md5 of key>`: an object's key, size, ETag, version, time, content headers, user
 *   metadata and blobs, as JSON (serde_json's: keys sorted, no spaces);
 * - `uploads/<id>`: a multipart upload's key, headers, metadata and parts;
 * - `blobs/<id>`: an object's or a part's bytes, never rewritten;
 * - `tmp/`: where every file is written first, then moved in; `lock`, an empty file.
 *
 * A call that reads before it writes holds the store's lock, against every runtime over the
 * store: other tabs, shards and processes (store-lock.ts; workerd's is a file lock). A version and a blob id are 16 random bytes in hex.
 */

/** A PUT's body is stored a part at a time beyond this (bucket.rs `PART`). */
const PART = 8 << 20;
/** The largest part `PUT ?part` takes. */
const MAX_PART = 64 << 20;
const MAX_COMPLETE = 1 << 20;
const MAX_LIST = 1000;
/** An upload no part has reached for this long is abandoned (local.rs `STALE`). */
const STALE_MS = 24 * 60 * 60 * 1000;
const CHUNK = 64 << 10;

/** The content headers a write stores and a read answers, in bucket.rs's `named()` order. */
const CONTENT = [
  "content-type",
  "content-language",
  "content-disposition",
  "content-encoding",
  "cache-control",
] as const;

export type Content = Partial<Record<(typeof CONTENT)[number], string>>;

export interface StoredObject {
  size: number;
  version: string;
  etag: string;
  modified: number;
  headers: Content;
  metadata: [string, string][];
}

/** An object, as its file in `objects/` holds it. */
interface Meta {
  key: string;
  object: StoredObject;
  blobs: [string, number][];
}

/** A part of an upload: its ETag, size and blob. */
type Part = [string, number, string];

interface Upload {
  key: string;
  headers: Content;
  metadata: [string, string][];
  parts: Map<number, Part>;
}

/** A store refusal, as `cluster::Error::Refused`: S3's code and status. */
export class Refused extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const utf8 = new TextEncoder();

/** `a` against `b` in the order of their UTF-8 bytes: Rust's `str` order, a BTreeMap's. */
export function compareUtf8(a: string, b: string): number {
  const x = utf8.encode(a);
  const y = utf8.encode(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

/**
 * `value` as serde_json writes it (`Value::to_string()`, without `preserve_order`): object keys
 * in UTF-8 byte order, no spaces. Strings escape as JSON.stringify escapes them.
 */
export function serdeJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(serdeJson).join(",")}]`;
  if (value instanceof Map)
    return serdeJson(Object.fromEntries([...value].map(([k, v]) => [String(k), v])));
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    );
    entries.sort(([a], [b]) => compareUtf8(a, b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${serdeJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const random = () => bytesToHex(crypto.getRandomValues(new Uint8Array(16)));

const httpDate = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toUTCString();

function concat(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

async function readFile(files: FilesApi, path: string): Promise<Uint8Array | undefined> {
  const s = await files.stats(path);
  if (s?.kind !== "file") return undefined;
  const chunks: Uint8Array[] = [];
  for await (const c of files.read(path)) chunks.push(c);
  return concat(chunks);
}

async function readJson(files: FilesApi, path: string): Promise<any> {
  const bytes = await readFile(files, path);
  if (!bytes) return undefined;
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
}

const isText = (v: unknown): v is string => typeof v === "string";

function contentOf(json: unknown): Content {
  const out: Content = {};
  const o = (json ?? {}) as Record<string, unknown>;
  for (const name of CONTENT) if (isText(o[name])) out[name] = o[name];
  return out;
}

function metadataOf(json: unknown): [string, string][] {
  return Array.isArray(json) && json.every((p) => Array.isArray(p) && p.length === 2)
    ? (json as [string, string][])
    : [];
}

function metaOf(json: any): Meta | undefined {
  if (!json || !isText(json.key) || typeof json.size !== "number") return undefined;
  if (typeof json.modified !== "number" || !Array.isArray(json.blobs)) return undefined;
  return {
    key: json.key,
    object: {
      size: json.size,
      version: isText(json.version) ? json.version : "",
      etag: isText(json.etag) ? json.etag : "",
      modified: json.modified,
      headers: contentOf(json.headers),
      metadata: metadataOf(json.metadata),
    },
    blobs: json.blobs,
  };
}

const metaJson = (m: Meta) =>
  serdeJson({
    key: m.key,
    size: m.object.size,
    etag: m.object.etag,
    version: m.object.version,
    modified: m.object.modified,
    headers: m.object.headers,
    metadata: m.object.metadata,
    blobs: m.blobs,
  });

function uploadOf(json: any): Upload | undefined {
  if (!json || !isText(json.key) || typeof json.parts !== "object" || json.parts === null)
    return undefined;
  const parts = new Map<number, Part>();
  for (const [n, p] of Object.entries(json.parts)) {
    const k = Number(n);
    if (Number.isInteger(k) && k >= 0 && Array.isArray(p)) parts.set(k, p as Part);
  }
  return {
    key: json.key,
    headers: contentOf(json.headers),
    metadata: metadataOf(json.metadata),
    parts,
  };
}

const uploadJson = (u: Upload) =>
  serdeJson({
    key: u.key,
    headers: u.headers,
    metadata: u.metadata,
    parts: new Map([...u.parts].sort(([a], [b]) => a - b)),
  });

/** A read's range, as bucket.rs's `Range`. */
export type Range = { offset: number; length?: number } | { suffix: number };

/** The offset and length `range` is of an object of `size` bytes, or undefined (416). */
export function rangeOf(range: Range, size: number): [number, number] | undefined {
  if ("suffix" in range) {
    if (range.suffix === 0 || size === 0) return undefined;
    const n = Math.min(range.suffix, size);
    return [size - n, n];
  }
  if (range.offset >= size) return undefined;
  return [range.offset, Math.min(range.length ?? size - range.offset, size - range.offset)];
}

/** bucket.rs `range`: `bytes=a-b`, `bytes=a-` or `bytes=-n`; anything else is refused. */
function parseRange(header: string): Range {
  const invalid = () => new Refused(400, "InvalidArgument", `Range: ${header}`);
  if (!header.startsWith("bytes=")) throw invalid();
  const spec = header.slice(6);
  const dash = spec.indexOf("-");
  if (dash < 0) throw invalid();
  const number = (t: string) => {
    if (!/^\d+$/.test(t.trim())) throw invalid();
    return Number(t.trim());
  };
  const first = spec.slice(0, dash).trim();
  const last = spec.slice(dash + 1).trim();
  if (first === "") return { suffix: number(last) };
  if (last === "") return { offset: number(first) };
  const [a, b] = [number(first), number(last)];
  const length = b + 1 - a;
  if (!(length > 0)) throw invalid();
  return { offset: a, length };
}

/** local.rs `Local`: the store in the directory `root` of `files`. */
export class LocalBucketStore implements BucketStore {
  readonly files: FilesApi;
  readonly root: string;
  /** The least size of a part but the last, at completion. */
  readonly minPart: number;
  /** Runs before the store is first used (a migration of an older layout). */
  readonly prepare?: (store: LocalBucketStore) => Promise<void>;
  /** `Local::locked`: excludes every store over `root`, in this process and others (store-lock.ts). */
  readonly locked: Locked;
  #ready: Promise<void> | undefined;

  constructor(
    files: FilesApi,
    root: string,
    minPart = 5 * 1024 * 1024,
    prepare?: (store: LocalBucketStore) => Promise<void>,
  ) {
    this.files = files;
    this.root = root;
    this.minPart = minPart;
    this.prepare = prepare;
    this.locked = storeLock(files, root);
  }

  path(dir: string, name: string) {
    return `${this.root}/${dir}/${name}`;
  }

  /** `Local::open`: the directories, `lock`, a sweep of stale uploads and temporaries. */
  open(): Promise<void> {
    this.#ready ??= this.locked(async () => {
      await this.prepare?.(this);
      for (const dir of ["objects", "uploads", "blobs", "tmp"])
        await this.files.mkdir(`${this.root}/${dir}`);
      if (!(await this.files.exists(`${this.root}/lock`)))
        await this.files.write(`${this.root}/lock`, []);
      await this.#sweep();
    });
    return this.#ready;
  }

  async #sweep() {
    for (const dir of ["uploads", "tmp"]) {
      for await (const f of this.files.list(`${this.root}/${dir}`)) {
        if (f.kind !== "file") continue;
        const s = await this.files.stats(f.path);
        if (s?.kind !== "file" || !(Date.now() - s.lastModified >= STALE_MS)) continue;
        const upload = dir === "uploads" ? uploadOf(await readJson(this.files, f.path)) : undefined;
        if (upload) await this.#forget(f.name, upload);
        else await this.files.remove(f.path);
      }
    }
  }

  /** The object `key`, as its file holds it now. */
  async meta(key: string): Promise<Meta | undefined> {
    const m = metaOf(await readJson(this.files, this.path("objects", objectFile(key))));
    return m?.key === key ? m : undefined;
  }

  /** Every object, by key, in UTF-8 order. */
  async index(): Promise<Meta[]> {
    const out: Meta[] = [];
    for await (const f of this.files.list(`${this.root}/objects`)) {
      if (f.kind !== "file") continue;
      const m = metaOf(await readJson(this.files, f.path));
      if (m) out.push(m);
    }
    out.sort((a, b) => compareUtf8(a.key, b.key));
    return out;
  }

  /** Writes `body` to `dir/name`, by way of `tmp/`. */
  async save(dir: string, name: string, body: Uint8Array | string) {
    const temp = this.path("tmp", random());
    await this.files.write(temp, [typeof body === "string" ? utf8.encode(body) : body]);
    if (!(await this.files.move(temp, this.path(dir, name))))
      throw new Error(`could not move ${temp} to ${this.path(dir, name)}`);
  }

  /**
   * Writes the object `key` as it was stored elsewhere (a migration): its bytes in one blob,
   * its version and modification time as given. Not under the lock: for `prepare`.
   */
  async importObject(
    key: string,
    object: Omit<StoredObject, "size">,
    bytes: Uint8Array,
  ): Promise<void> {
    const blobs: [string, number][] = [[await this.#putBlob(bytes), bytes.byteLength]];
    const stored = { ...object, size: bytes.byteLength };
    await this.save("objects", objectFile(key), metaJson({ key, object: stored, blobs }));
  }

  async #putBlob(body: Uint8Array): Promise<string> {
    const id = random();
    await this.save("blobs", id, body);
    return id;
  }

  async #dropBlobs(blobs: { 0: string }[]) {
    for (const [id] of blobs as [string][]) await this.files.remove(this.path("blobs", id));
  }

  /** `commit`: writes `blobs` at `key` if `guard` holds, else drops them. Under the lock. */
  async #commit(
    key: string,
    object: StoredObject,
    blobs: [string, number][],
    guard: Guard | undefined,
  ): Promise<StoredObject | undefined> {
    const current = await this.meta(key);
    const holds =
      guard === undefined ||
      (guard === "absent" && current === undefined) ||
      (typeof guard === "object" &&
        current !== undefined &&
        guard.match === current.object.version);
    if (!holds) {
      await this.#dropBlobs(blobs);
      return undefined;
    }
    const stored = { ...object, version: random(), modified: Date.now() };
    await this.save("objects", objectFile(key), metaJson({ key, object: stored, blobs }));
    if (current) await this.#dropBlobs(current.blobs);
    return stored;
  }

  async #upload(key: string, id: string): Promise<Upload> {
    const ours = /^[0-9a-f]{32}$/.test(id);
    const upload = ours
      ? uploadOf(await readJson(this.files, this.path("uploads", id)))
      : undefined;
    if (upload?.key !== key) throw new Refused(404, "NoSuchUpload", `UPLOAD ${key}`);
    return upload;
  }

  async #forget(id: string, upload: Upload) {
    for (const [, , blob] of upload.parts.values())
      await this.files.remove(this.path("blobs", blob));
    await this.files.remove(this.path("uploads", id));
  }

  async head(key: string) {
    return (await this.meta(key))?.object;
  }

  /** The object `key` and its bytes in `range`. */
  async read(key: string, range: Range | undefined) {
    for (let attempt = 0; ; attempt++) {
      const meta = await this.meta(key);
      if (!meta) return undefined;
      const { object, blobs } = meta;
      let offset = 0;
      let length = object.size;
      if (range) {
        const r = rangeOf(range, object.size);
        if (!r) throw new Refused(416, "InvalidRange", `GET ${key}`);
        [offset, length] = r;
      }
      const parts: { path: string; start: number; length: number }[] = [];
      let at = 0;
      const end = offset + length;
      for (const [id, size] of blobs) {
        const from = Math.max(offset, at);
        const to = Math.min(end, at + size);
        if (from < to)
          parts.push({ path: this.path("blobs", id), start: from - at, length: to - from });
        at += size;
      }
      // A blob gone is most likely an object rewritten since its file was read.
      let gone = false;
      for (const p of parts) if (!(await this.files.exists(p.path))) gone = true;
      if (gone && attempt < 2) continue;
      return {
        object,
        range: range ? ([offset, length] as [number, number]) : undefined,
        length,
        body: this.#stream(parts),
      };
    }
  }

  #stream(parts: { path: string; start: number; length: number }[]): ReadableStream<Uint8Array> {
    const files = this.files;
    let i = 0;
    let it: AsyncIterator<Uint8Array> | undefined;
    return new ReadableStream<Uint8Array>({
      async pull(c) {
        for (;;) {
          if (i >= parts.length) return c.close();
          const p = parts[i];
          if (p.length === 0) {
            i++;
            continue;
          }
          it ??= files.read(p.path, { start: p.start, length: p.length })[Symbol.asyncIterator]();
          const { done, value } = await it.next();
          if (done) {
            it = undefined;
            i++;
            continue;
          }
          for (let at = 0; at < value.byteLength; at += CHUNK)
            c.enqueue(value.subarray(at, at + CHUNK));
          return;
        }
      },
    });
  }

  /** `Local::page`: a page of the keys under `prefix`; a token is a page's last key or prefix. */
  async page(
    prefix: string,
    startAfter: string | undefined,
    delimiter: string | undefined,
    max: number,
    token: string | undefined,
  ) {
    const opts = [startAfter, token].filter((v): v is string => v !== undefined);
    const after = opts.sort(compareUtf8).at(-1) ?? "";
    const excluded = compareUtf8(after, prefix) >= 0 && after !== "";
    const page = {
      entries: [] as { key: string; o: StoredObject }[],
      prefixes: [] as string[],
      token: null as string | null,
    };
    let last: string | undefined;
    for (const meta of await this.index()) {
      const key = meta.key;
      const c = compareUtf8(key, excluded ? after : prefix);
      if (excluded ? c <= 0 : c < 0) continue;
      if (!key.startsWith(prefix)) break;
      const rest = key.slice(prefix.length);
      const at = delimiter ? rest.indexOf(delimiter) : -1;
      const common = at >= 0 ? `${prefix}${rest.slice(0, at + delimiter!.length)}` : undefined;
      if (common !== undefined && (compareUtf8(common, after) <= 0 || last === common)) continue;
      if (page.entries.length + page.prefixes.length === max) {
        page.token = last ?? null;
        break;
      }
      if (common !== undefined) {
        page.prefixes.push(common);
        last = common;
      } else {
        page.entries.push({ key, o: meta.object });
        last = key;
      }
    }
    return page;
  }

  /** `Local::write`: one blob, committed under the lock if `guard` holds. */
  async write(
    key: string,
    body: Uint8Array,
    guard: Guard | undefined,
    headers: Content,
    metadata: [string, string][],
  ) {
    const etag = bytesToHex(md5(body));
    const blobs: [string, number][] = [[await this.#putBlob(body), body.byteLength]];
    const object: StoredObject = {
      size: body.byteLength,
      version: "",
      etag,
      modified: 0,
      headers,
      metadata,
    };
    return this.locked(() => this.#commit(key, object, blobs, guard));
  }

  async begin(key: string, headers: Content, metadata: [string, string][]): Promise<string> {
    const id = random();
    await this.save("uploads", id, uploadJson({ key, headers, metadata, parts: new Map() }));
    return id;
  }

  async part(key: string, upload: string, n: number, body: Uint8Array): Promise<string> {
    if (!(Number.isInteger(n) && n >= 1 && n <= 10_000))
      throw new Refused(400, "InvalidArgument", `PART ${key}`);
    const etag = bytesToHex(md5(body));
    const blob = await this.#putBlob(body);
    try {
      const old = await this.locked(async () => {
        const state = await this.#upload(key, upload);
        const old = state.parts.get(n);
        state.parts.set(n, [etag, body.byteLength, blob]);
        await this.save("uploads", upload, uploadJson(state));
        return old;
      });
      if (old) await this.files.remove(this.path("blobs", old[2]));
    } catch (e) {
      await this.files.remove(this.path("blobs", blob));
      throw e;
    }
    return etag;
  }

  complete(key: string, upload: string, parts: [number, string][]) {
    return this.locked(async () => {
      const what = `COMPLETE ${key}`;
      const state = await this.#upload(key, upload);
      if (parts.length === 0) throw new Refused(400, "MalformedXML", what);
      for (let i = 1; i < parts.length; i++)
        if (parts[i - 1][0] >= parts[i][0]) throw new Refused(400, "InvalidPartOrder", what);
      const chosen: Part[] = [];
      for (const [i, [n, etag]] of parts.entries()) {
        const part = state.parts.get(n);
        if (!part || part[0] !== etag.replace(/^"+|"+$/g, ""))
          throw new Refused(400, "InvalidPart", what);
        if (i + 1 < parts.length && part[1] < this.minPart)
          throw new Refused(400, "EntityTooSmall", what);
        chosen.push(part);
      }
      const digests = concat(
        chosen.map((p) => {
          try {
            return hexToBytes(p[0]);
          } catch {
            return new Uint8Array();
          }
        }),
      );
      const etag = `${bytesToHex(md5(digests))}-${parts.length}`;
      const size = chosen.reduce((n, p) => n + p[1], 0);
      const blobs = chosen.map((p): [string, number] => [p[2], p[1]]);
      const object: StoredObject = {
        size,
        version: "",
        etag,
        modified: 0,
        headers: state.headers,
        metadata: state.metadata,
      };
      const stored = await this.#commit(key, object, blobs, undefined);
      for (const [n] of parts) state.parts.delete(n);
      await this.#forget(upload, state);
      return { version: stored?.version, etag, modified: stored?.modified };
    });
  }

  abort(key: string, upload: string) {
    return this.locked(async () => this.#forget(upload, await this.#upload(key, upload)));
  }

  async parts(key: string, upload: string) {
    const state = await this.#upload(key, upload);
    return [...state.parts]
      .sort(([a], [b]) => a - b)
      .map(([n, [etag, size]]) => ({ part: n, etag, size }));
  }

  delete(key: string) {
    return this.locked(async () => {
      const meta = await this.meta(key);
      if (meta) {
        await this.files.remove(this.path("objects", objectFile(key)));
        await this.#dropBlobs(meta.blobs);
      }
    });
  }

  /** A copy of blob `id` of `from` here, read and written as a stream: its new id. */
  async #copyBlob(from: LocalBucketStore, id: string): Promise<string> {
    const copy = random();
    const temp = this.path("tmp", random());
    await this.files.write(temp, from.files.read(from.path("blobs", id)));
    if (!(await this.files.move(temp, this.path("blobs", copy))))
      throw new Error(`could not move ${temp} to ${this.path("blobs", copy)}`);
    return copy;
  }

  /**
   * Moves every object and open upload of `from`, a store nothing else uses meanwhile, into this
   * one, then removes `from`'s directory (statewalker/cellb.dev#540: the R2 stores the threads of
   * `startProjectShards` kept apart). An object keeps its bytes (its blobs copied as streams),
   * headers, metadata, version, ETag and time; of a key this store holds already, the newer one
   * stays. An upload keeps its ID and parts. Each is in place here (blobs, then its record, each
   * renamed into place) before it leaves `from`, so a move cut short anywhere is finished by the
   * next: it finds what was copied already in both, and keeps this store's.
   */
  async adopt(from: LocalBucketStore): Promise<{ objects: number; uploads: number }> {
    await this.open();
    await from.open();
    let objects = 0;
    let uploads = 0;
    for (const m of await from.index()) {
      await this.locked(async () => {
        const current = await this.meta(m.key);
        if (current && current.object.modified >= m.object.modified) return;
        const blobs: [string, number][] = [];
        for (const [id, size] of m.blobs) blobs.push([await this.#copyBlob(from, id), size]);
        await this.save("objects", objectFile(m.key), metaJson({ ...m, blobs }));
        if (current) await this.#dropBlobs(current.blobs);
        objects++;
      });
      // Its record first: no record of `from` names a blob gone.
      await from.files.remove(from.path("objects", objectFile(m.key)));
      await from.#dropBlobs(m.blobs);
    }
    const listed: { kind: string; name: string; path: string }[] = [];
    for await (const f of from.files.list(`${from.root}/uploads`)) listed.push(f);
    for (const f of listed) {
      if (f.kind !== "file") continue;
      const upload = uploadOf(await readJson(from.files, f.path));
      if (!upload) continue;
      await this.locked(async () => {
        if (uploadOf(await readJson(this.files, this.path("uploads", f.name)))) return;
        const parts = new Map<number, Part>();
        for (const [n, [etag, size, blob]] of upload.parts)
          parts.set(n, [etag, size, await this.#copyBlob(from, blob)]);
        await this.save("uploads", f.name, uploadJson({ ...upload, parts }));
        uploads++;
      });
      await from.files.remove(f.path);
      for (const [, , blob] of upload.parts.values())
        await from.files.remove(from.path("blobs", blob));
    }
    await from.files.remove(from.root);
    return { objects, uploads };
  }
}

/** A write's guard: `If-Match: <x-version>` or `If-None-Match: *`. */
export type Guard = "absent" | { match: string };

/** What a write answers of the object it wrote (cluster/bucket.rs `Written`). */
export interface Written {
  version?: string;
  etag: string;
  modified?: number;
}

/**
 * Where a `bucket` service keeps its objects (cluster/bucket.rs's `Store` under a `Bucket`'s
 * prefix): a local store (`LocalBucketStore`, local.rs), or a directory of a cluster's bucket
 * (cluster-bucket.ts).
 */
export interface BucketStore {
  /** Bodies a PUT writes in one call, up to this many bytes; beyond, a multipart upload. */
  readonly partSize?: number;
  open(): Promise<void>;
  head(key: string): Promise<StoredObject | undefined>;
  read(
    key: string,
    range: Range | undefined,
  ): Promise<
    | {
        object: StoredObject;
        range: [number, number] | undefined;
        length: number;
        body: ReadableStream<Uint8Array>;
      }
    | undefined
  >;
  page(
    prefix: string,
    startAfter: string | undefined,
    delimiter: string | undefined,
    max: number,
    token: string | undefined,
  ): Promise<{
    entries: { key: string; o: StoredObject }[];
    prefixes: string[];
    token: string | null;
  }>;
  /** Undefined when `guard` failed and nothing was written. */
  write(
    key: string,
    body: Uint8Array,
    guard: Guard | undefined,
    headers: Content,
    metadata: [string, string][],
  ): Promise<Written | undefined>;
  begin(key: string, headers: Content, metadata: [string, string][]): Promise<string>;
  part(key: string, upload: string, n: number, body: Uint8Array): Promise<string>;
  complete(key: string, upload: string, parts: [number, string][]): Promise<Written>;
  abort(key: string, upload: string): Promise<void>;
  parts(key: string, upload: string): Promise<{ part: number; etag: string; size: number }[]>;
  delete(key: string): Promise<void>;
}

/** local.rs `object_file`: the MD5 of the key, in hex. */
export const objectFile = (key: string) => bytesToHex(md5(utf8.encode(key)));

/** What `BLOBS.fetch(url, init)` takes: r2.js passes a URL and a RequestInit. */
export interface BlobsInit {
  method?: string;
  headers?: Record<string, string> | Headers;
  body?: ReadableStream<Uint8Array> | Uint8Array | string | null;
}

const json = (status: number, value: unknown) => {
  const body = serdeJson(value);
  return new Response(body, {
    status,
    headers: {
      "content-type": "application/json",
      "content-length": String(utf8.encode(body).byteLength),
    },
  });
};

function versioned(etag: string, version: string, modified: number): Headers {
  const h = new Headers();
  h.append("etag", `"${etag}"`);
  h.append("x-version", version);
  h.append("last-modified", httpDate(modified));
  h.append("x-modified", String(modified));
  return h;
}

function objectHeaders(o: StoredObject, range?: [number, number]): Headers {
  const h = versioned(o.etag, o.version, o.modified);
  for (const name of CONTENT) if (o.headers[name] !== undefined) h.append(name, o.headers[name]!);
  for (const [name, value] of o.metadata) h.append(`x-meta-${name}`, value);
  if (range)
    h.append(
      "content-range",
      `bytes ${range[0]}-${Math.max(range[0] + range[1] - 1, 0)}/${o.size}`,
    );
  return h;
}

/** Reads `body` a part of `PART` bytes at a time. */
function partReader(body: BlobsInit["body"]) {
  const reader = body instanceof ReadableStream ? body.getReader() : undefined;
  let pending: Uint8Array | undefined =
    typeof body === "string" ? utf8.encode(body) : body instanceof Uint8Array ? body : undefined;
  let done = reader === undefined && pending === undefined;
  /** Up to `limit` bytes; fewer only at the end. */
  return async (limit: number): Promise<Uint8Array> => {
    const chunks: Uint8Array[] = [];
    let n = 0;
    while (n < limit) {
      if (!pending || pending.byteLength === 0) {
        if (done || !reader) {
          if (!reader) done = true;
          pending = undefined;
          break;
        }
        const r = await reader.read();
        if (r.done) {
          done = true;
          break;
        }
        pending = r.value;
        continue;
      }
      const take = Math.min(limit - n, pending.byteLength);
      chunks.push(pending.subarray(0, take));
      pending = pending.subarray(take);
      n += take;
    }
    return concat(chunks);
  };
}

/**
 * The `bucket` service's HTTP API (bucket.rs `BucketRequest`) over `store`: what `r2.js` reaches
 * as `env.BLOBS.fetch(url, init)`.
 */
/** Whether every character of `s` is ASCII. */
const isAscii = (s: string) => {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return false;
  return true;
};

export function bucketService(store: BucketStore) {
  const refuse = (status: number, code: string, message: string) => json(status, { code, message });
  const written = (w: { etag: string; version?: string; modified?: number }) => {
    const h = versioned(w.etag, w.version ?? "", w.modified ?? Date.now());
    h.set("content-length", "0");
    return new Response(null, { status: 200, headers: h });
  };
  const ascii = (h: Headers, name: string) => {
    const v = h.get(name);
    if (v !== null && !isAscii(v))
      throw new Refused(400, "InvalidArgument", `${name}: not an ASCII value`);
    return v ?? undefined;
  };
  const described = (h: Headers): [Content, [string, string][]] => {
    const content: Content = {};
    for (const name of CONTENT) {
      const v = ascii(h, name);
      if (v !== undefined) content[name] = v;
    }
    const metadata: [string, string][] = [];
    for (const [name, value] of h)
      if (name.startsWith("x-meta-")) {
        if (!isAscii(value))
          throw new Refused(400, "InvalidArgument", `${name}: not an ASCII value`);
        metadata.push([name.slice(7), value]);
      }
    return [content, metadata];
  };

  async function handle(url: string, init: BlobsInit): Promise<Response> {
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    const rest = url.replace(/^[a-z]+:\/\/[^/]*/i, "");
    const q = rest.indexOf("?");
    const path = q < 0 ? rest : rest.slice(0, q);
    const query = new URLSearchParams(q < 0 ? "" : rest.slice(q + 1));
    let key: string;
    try {
      key = decodeURIComponent(path.replace(/^\//, ""));
    } catch {
      return refuse(400, "InvalidArgument", "the key is not UTF-8");
    }
    if (key.split("/").some((s) => s === "." || s === ".."))
      return refuse(400, "InvalidArgument", "a key has a . or .. segment");
    const param = (name: string) => query.get(name) ?? undefined;
    if (key === "") {
      if (method === "GET" && query.has("list")) return list(query);
      return refuse(404, "NoSuchKey", "no key");
    }
    const uploads = query.has("uploads");
    const upload = param("upload");
    if (method === "POST" && uploads && upload === undefined) {
      const [content, metadata] = described(headers);
      return json(200, { uploadId: await store.begin(key, content, metadata) });
    }
    if (method === "PUT" && !uploads && upload !== undefined) {
      const n = Number.parseInt(param("part") ?? "", 10);
      if (!/^\d+$/.test(param("part") ?? "") || !(n <= 0xffffffff))
        return refuse(400, "InvalidArgument", "part=<n>");
      const read = partReader(init.body);
      const part = await read(MAX_PART);
      if (part.byteLength === MAX_PART && (await read(1)).byteLength > 0)
        return refuse(400, "EntityTooLarge", `a part over ${MAX_PART} bytes`);
      return json(200, { etag: await store.part(key, upload, n, part) });
    }
    if (method === "POST" && !uploads && upload !== undefined) {
      const read = partReader(init.body);
      const sent = await read(MAX_COMPLETE);
      if (sent.byteLength === MAX_COMPLETE) return refuse(400, "MalformedXML", "too many parts");
      const malformed = () => refuse(400, "MalformedXML", "expected [{part, etag}]");
      let parts: unknown;
      try {
        parts = JSON.parse(new TextDecoder().decode(sent));
      } catch {
        return malformed();
      }
      if (!Array.isArray(parts)) return malformed();
      const chosen: [number, string][] = [];
      for (const p of parts as { part?: unknown; etag?: unknown }[]) {
        if (!Number.isInteger(p?.part) || (p.part as number) < 0 || (p.part as number) > 0xffffffff)
          return malformed();
        if (typeof p.etag !== "string") return malformed();
        chosen.push([p.part as number, p.etag]);
      }
      return written(await store.complete(key, upload, chosen));
    }
    if (method === "GET" && !uploads && upload !== undefined)
      return json(200, await store.parts(key, upload));
    if (method === "DELETE" && !uploads && upload !== undefined) {
      await store.abort(key, upload);
      return new Response(null, { status: 204 });
    }
    if (uploads || upload !== undefined) return refuse(400, "InvalidArgument", "unknown request");
    return object(method, key, headers, init.body);
  }

  async function object(method: string, key: string, headers: Headers, body: BlobsInit["body"]) {
    const absent = () => refuse(404, "NoSuchKey", key);
    switch (method) {
      case "HEAD": {
        const o = await store.head(key);
        if (!o) return absent();
        const h = objectHeaders(o);
        h.set("content-length", String(o.size));
        return new Response(null, { status: 200, headers: h });
      }
      case "GET": {
        const header = ascii(headers, "range");
        const range = header === undefined ? undefined : parseRange(header);
        const r = await store.read(key, range);
        if (!r) return absent();
        const h = objectHeaders(r.object, r.range);
        h.set("content-length", String(r.length));
        return new Response(r.body, { status: r.range ? 206 : 200, headers: h });
      }
      case "PUT": {
        const im = ascii(headers, "if-match");
        const inm = ascii(headers, "if-none-match");
        let guard: Guard | undefined;
        if (im !== undefined && inm === undefined) guard = { match: im };
        else if (im === undefined && inm === "*") guard = "absent";
        else if (im !== undefined || inm !== undefined)
          return refuse(
            400,
            "InvalidArgument",
            "a write takes If-Match: <x-version> or If-None-Match: *",
          );
        const [content, metadata] = described(headers);
        const read = partReader(body);
        const size = store.partSize ?? PART;
        let part = await read(size);
        let next = part.byteLength === size ? await read(1) : new Uint8Array();
        if (next.byteLength === 0) {
          const w = await store.write(key, part, guard, content, metadata);
          if (!w) return refuse(412, "PreconditionFailed", key);
          return written(w);
        }
        if (guard)
          return refuse(400, "InvalidArgument", `a conditional write of over ${size} bytes`);
        const upload = await store.begin(key, content, metadata);
        try {
          const parts: [number, string][] = [];
          for (let n = 1; ; n++) {
            parts.push([n, await store.part(key, upload, n, part)]);
            if (next.byteLength === 0) break;
            const more = await read(size - 1);
            part = concat([next, more]);
            next = part.byteLength === size ? await read(1) : new Uint8Array();
          }
          return written(await store.complete(key, upload, parts));
        } catch (e) {
          await store.abort(key, upload).catch(() => {});
          throw e;
        }
      }
      case "DELETE":
        await store.delete(key);
        return new Response(null, { status: 204 });
    }
    return refuse(501, "NotImplemented", "method");
  }

  async function list(query: URLSearchParams) {
    const some = (name: string) => {
      const v = query.get(name);
      return v === null || v === "" ? undefined : v;
    };
    let max = MAX_LIST;
    const m = some("max");
    if (m !== undefined) {
      const n = /^\d+$/.test(m) ? Number(m) : Number.NaN;
      if (!(n > 0)) return refuse(400, "InvalidArgument", `max=${m}`);
      max = Math.min(n, MAX_LIST);
    }
    const page = await store.page(
      some("prefix") ?? "",
      some("start-after"),
      some("delimiter"),
      max,
      some("token"),
    );
    return json(200, {
      objects: page.entries.map(({ key, o }) => ({
        key,
        size: o.size,
        etag: o.etag,
        version: o.version,
        modified: o.modified,
      })),
      prefixes: page.prefixes,
      token: page.token,
      order: "utf-8",
    });
  }

  return {
    async fetch(url: string, init: BlobsInit = {}): Promise<Response> {
      await store.open();
      try {
        return await handle(url, init);
      } catch (e) {
        if (e instanceof Refused) return refuse(e.status < 400 ? 500 : e.status, e.code, e.message);
        return refuse(500, "InternalError", String((e as Error)?.message ?? e));
      }
    },
  };
}
