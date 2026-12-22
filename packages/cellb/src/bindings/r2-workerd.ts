import { md5, sha1 } from "@noble/hashes/legacy.js";
import { sha256, sha384, sha512 } from "@noble/hashes/sha2.js";
import type { FilesApi } from "@statewalker/webrun-files";
import "../core/workerd-extensions.js";
// @ts-expect-error — vendored JS (scripts/vendor-workerd-r2.mjs)
import { r2Engine } from "../../vendor/workerd-r2/r2.js";
import { presentHeaders, utf8Bytes } from "../ws/fetch-text.js";
import {
  asR2Bucket,
  type Condition,
  conditionOf,
  httpMetadataOf,
  type R2Conditional,
  type R2HTTPMetadata,
  type R2ListOptions,
  R2Object,
  R2ObjectBody,
  type R2PutValue,
  type StoredMeta,
  toBytes,
} from "./r2.js";
import { type BucketStore, bucketService, LocalBucketStore } from "./r2-blobs.js";
import { migrateCellbR2Layout } from "./r2-migrate.js";

/**
 * R2 as `workerd serve` runs a wrangler project's `r2_buckets` (cli/project.rs `r2_services`):
 * workerd's own R2 engine (`/workerd/r2.js`, vendored unchanged) over a `bucket` service, its
 * local store in the state directory's `r2/` (r2-blobs.ts), and in front of it the binding:
 * workerd's C++ R2 binding (api/r2-bucket.c++, r2-multipart.c++, r2-rpc.c++), which turns each
 * call into the engine's HTTP protocol (a JSON request, `CF-R2-Request` for reads, a JSON prefix
 * of the body for writes) and its answers into R2Objects and errors. One engine and one store
 * serve every bucket: an object of bucket `b` is the store's `<encodeURIComponent(b)>/<key>`.
 */

// ---- The engine's globals: workerd's crypto (with MD5) and FixedLengthStream ------------------

const HASHES = {
  MD5: md5,
  "SHA-1": sha1,
  "SHA-256": sha256,
  "SHA-384": sha384,
  "SHA-512": sha512,
} as const;
type HashName = keyof typeof HASHES;

const hashOf = (algorithm: string | { name: string }) => {
  const name = (typeof algorithm === "string" ? algorithm : algorithm.name).toUpperCase();
  const hash = HASHES[name as HashName];
  if (!hash) throw new TypeError(`Unrecognized hash algorithm: ${name}`);
  return hash;
};

const viewOf = (data: ArrayBuffer | ArrayBufferView) =>
  ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);

/** workerd's `crypto.DigestStream`: a WritableStream whose `digest` is its bytes' hash. */
class DigestStream extends WritableStream<ArrayBuffer | ArrayBufferView> {
  readonly digest: Promise<ArrayBuffer>;
  constructor(algorithm: string | { name: string }) {
    const h = hashOf(algorithm).create();
    let done!: (v: ArrayBuffer) => void;
    let fail!: (e: unknown) => void;
    const digest = new Promise<ArrayBuffer>((res, rej) => {
      done = res;
      fail = rej;
    });
    super({
      write: (chunk) => void h.update(viewOf(chunk)),
      close: () => done(h.digest().slice().buffer),
      abort: (e) => fail(e),
    });
    this.digest = digest;
    digest.catch(() => {});
  }
}

const engineCrypto = {
  subtle: {
    async digest(algorithm: string | { name: string }, data: ArrayBuffer | ArrayBufferView) {
      return hashOf(algorithm)(viewOf(data)).slice().buffer;
    },
  },
  DigestStream,
  getRandomValues: <T extends ArrayBufferView>(a: T) => crypto.getRandomValues(a as never) as T,
};

const FixedLengthStream = (globalThis as unknown as { FixedLengthStream: unknown })
  .FixedLengthStream;

interface Engine {
  default: {
    fetch(request: unknown, env: unknown, ctx: { props: { bucket: string } }): Promise<Response>;
  };
}

/** What r2.js reads of a request: its method, headers and body. */
interface EngineRequest {
  method: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
}

const once = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      if (bytes.byteLength) c.enqueue(bytes);
      c.close();
    },
  });

/** The engine and its store: `workerd serve`'s `<name>-r2` service and `<name>-blobs`. */
export interface WorkerdR2<S extends BucketStore = LocalBucketStore> {
  /** A call of the engine for bucket `name`, as the binding makes it. */
  call(name: string, request: EngineRequest): Promise<Response>;
  readonly store: S;
}

/** workerd's R2 engine over `store`, its `BLOBS` (a `bucket` service of the store). */
export function r2EngineOver<S extends BucketStore>(store: S): WorkerdR2<S> {
  const env = { BLOBS: bucketService(store) };
  const engine = r2Engine({ crypto: engineCrypto, FixedLengthStream }) as Engine;
  return {
    store,
    call: (bucket, request) => engine.default.fetch(request, env, { props: { bucket } }),
  };
}

const engines = new WeakMap<FilesApi, Map<string, WorkerdR2>>();

/**
 * The R2 engine whose store is `root` (default `/r2`, the state directory's `r2/`) in `files`:
 * one per store, so that every binding over it shares its lock. An older CellB layout found
 * there (`r2/<bucket>/meta/…`) is migrated when the store first opens (r2-migrate.ts).
 */
export function workerdR2(files: FilesApi, root = "/r2"): WorkerdR2 {
  let byRoot = engines.get(files);
  if (!byRoot) {
    byRoot = new Map();
    engines.set(files, byRoot);
  }
  const found = byRoot.get(root);
  if (found) return found;
  const made = r2EngineOver(new LocalBucketStore(files, root, undefined, migrateCellbR2Layout));
  byRoot.set(root, made);
  return made;
}

// ---- The binding: workerd's C++ R2Bucket ------------------------------------------------------

/** capnp's JSON for a UInt64: a string. */
const u64 = (n: number) => String(n);
const encoder = new TextEncoder();

interface R2Answer {
  error?: { v4code: number; message: string };
  meta?: any;
  body?: ReadableStream<Uint8Array> | null;
}

/** r2-rpc.c++: an answer's `CF-R2-Error`, its JSON metadata and its body. */
async function answerOf(res: Response): Promise<R2Answer> {
  const out: R2Answer = {};
  const error = res.headers.get("cf-r2-error");
  if (error !== null) {
    try {
      out.error = JSON.parse(error);
    } catch {
      out.error = { v4code: 0, message: "Unspecified error" };
    }
  }
  const size = Number.parseInt(res.headers.get("cf-r2-metadata-size") ?? "", 10);
  if (!(size >= 0)) {
    await res.body?.cancel();
    return out;
  }
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let have = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    have += value.byteLength;
    if (have >= size) break;
  }
  const all = new Uint8Array(have);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  out.meta = JSON.parse(new TextDecoder().decode(all.subarray(0, size)));
  const rest = all.subarray(size);
  out.body = new ReadableStream<Uint8Array>({
    start(c) {
      if (rest.byteLength) c.enqueue(rest);
    },
    async pull(c) {
      const r = reader ? await reader.read() : { done: true as const, value: undefined };
      if (r.done) c.close();
      else c.enqueue(r.value);
    },
    cancel: (e) => reader?.cancel(e),
  });
  return out;
}

const NOT_FOUND = 10007;
const PRECONDITION_FAILED = 10031;

function throwIfError(action: string, a: R2Answer) {
  if (a.error) throw new Error(`${action}: ${a.error.message} (${a.error.v4code})`);
}

/** parseObjectMetadata: an R2HeadResponse as the binding's StoredMeta. */
function metaOf(r: any, expected: { http: boolean; custom: boolean }): StoredMeta {
  let httpMetadata: R2HTTPMetadata | undefined;
  if (r.httpFields !== undefined) {
    const f = r.httpFields;
    const m: R2HTTPMetadata = {};
    if (f.contentType !== undefined) m.contentType = f.contentType;
    if (f.contentDisposition !== undefined) m.contentDisposition = f.contentDisposition;
    if (f.contentEncoding !== undefined) m.contentEncoding = f.contentEncoding;
    if (f.contentLanguage !== undefined) m.contentLanguage = f.contentLanguage;
    if (f.cacheControl !== undefined) m.cacheControl = f.cacheControl;
    if (f.cacheExpiry !== undefined && String(f.cacheExpiry) !== "18446744073709551615")
      m.cacheExpiry = new Date(Number(f.cacheExpiry));
    httpMetadata = m;
  } else if (expected.http) httpMetadata = {};
  let customMetadata: Record<string, string> | undefined;
  if (r.customFields !== undefined)
    customMetadata = Object.fromEntries(
      (r.customFields as { k: string; v: string }[]).map(({ k, v }) => [k, v]),
    );
  else if (expected.custom) customMetadata = {};
  const checksums: Record<string, string> = {};
  const names = ["md5", "sha1", "sha256", "sha384", "sha512"];
  for (const [i, name] of names.entries()) {
    const v = r.checksums?.[String(i)] ?? r.checksums?.[name];
    if (typeof v === "string" && v) checksums[name] = v;
  }
  return {
    key: String(r.name ?? ""),
    version: String(r.version ?? ""),
    size: Number(r.size ?? 0),
    etag: String(r.etag ?? ""),
    uploaded: Number(r.uploaded ?? 0),
    httpMetadata: httpMetadata as R2HTTPMetadata,
    customMetadata: customMetadata as Record<string, string>,
    checksums,
    storageClass: String(r.storageClass ?? ""),
  };
}

const rangeOf = (r: any) =>
  r?.range === undefined
    ? undefined
    : { offset: Number(r.range.offset ?? 0), length: Number(r.range.length ?? 0) };

/** initOnlyIf: the request's R2Conditional. */
function onlyIfJson(c: Condition | undefined) {
  if (!c) return undefined;
  const etags = (list: Condition["etagMatches"]) =>
    list?.map((e) =>
      e.type === "wildcard" ? { type: "wildcard" } : { value: e.value, type: e.type },
    );
  const out: Record<string, unknown> = {};
  if (c.etagMatches) out.etagMatches = etags(c.etagMatches);
  if (c.etagDoesNotMatch) out.etagDoesNotMatch = etags(c.etagDoesNotMatch);
  if (c.uploadedBefore !== undefined) {
    out.uploadedBefore = u64(c.uploadedBefore);
    if (c.secondsGranularity) out.secondsGranularity = true;
  }
  if (c.uploadedAfter !== undefined) {
    out.uploadedAfter = u64(c.uploadedAfter);
    if (c.secondsGranularity) out.secondsGranularity = true;
  }
  return out;
}

function httpFieldsJson(m: R2HTTPMetadata) {
  const out: Record<string, unknown> = {};
  if (m.contentType !== undefined) out.contentType = m.contentType;
  if (m.contentLanguage !== undefined) out.contentLanguage = m.contentLanguage;
  if (m.contentDisposition !== undefined) out.contentDisposition = m.contentDisposition;
  if (m.contentEncoding !== undefined) out.contentEncoding = m.contentEncoding;
  if (m.cacheControl !== undefined) out.cacheControl = m.cacheControl;
  if (m.cacheExpiry !== undefined) out.cacheExpiry = u64(new Date(m.cacheExpiry).getTime());
  return out;
}

const customFieldsJson = (m: Record<string, string>) =>
  Object.entries(m).map(([k, v]) => ({ k, v: String(v) }));

type Hash = string | ArrayBuffer | ArrayBufferView;

/** A put's checksum, as the binding checks and encodes it: hex, or base64 for the MD5. */
function hashJson(name: string, bytes: number, value: Hash, base64: boolean): string {
  let raw: Uint8Array;
  if (typeof value === "string") {
    if (value.length !== bytes * 2)
      throw new TypeError(`${name} is ${bytes * 2} hex characters, not ${value.length}`);
    if (!/^[0-9a-fA-F]*$/.test(value))
      throw new TypeError(`Provided ${name} wasn't a valid hex string`);
    raw = new Uint8Array(value.match(/../g)!.map((h) => Number.parseInt(h, 16)));
  } else {
    raw = viewOf(value);
    if (raw.byteLength !== bytes)
      throw new TypeError(`${name} is ${bytes} bytes, not ${raw.byteLength}`);
  }
  if (base64) return btoa(String.fromCharCode(...raw));
  return [...raw].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const HASH_FIELDS = [
  ["md5", "MD5", 16],
  ["sha1", "SHA-1", 20],
  ["sha256", "SHA-256", 32],
  ["sha384", "SHA-384", 48],
  ["sha512", "SHA-512", 64],
] as const;

function checkRangeNumber(what: string, label: string, v: number) {
  if (!(v >= 0))
    throw new RangeError(`Invalid ${what}. ${label} (${v}) must be greater than or equal to 0.`);
  if (!Number.isInteger(v))
    throw new RangeError(`Invalid range. ${label} (${v}) must be an integer, not floating point.`);
}

/**
 * An R2 binding of bucket `bucket` on `engine`: workerd's C++ R2Bucket, which builds each
 * request for the engine and parses its answer.
 */
export function r2BucketOverEngine(engine: Pick<WorkerdR2<BucketStore>, "call">, bucket: string) {
  const read = async (req: Record<string, unknown>) => {
    // The request's JSON in UTF-8, as the C++ binding sets it (a key may hold any character),
    // and the header as workerd's Headers gives the engine's JS its text (workerd-headers.ts).
    const headers = presentHeaders(
      new Headers({ "cf-r2-request": utf8Bytes(JSON.stringify({ version: 1, ...req })) }),
    );
    return answerOf(await engine.call(bucket, { method: "GET", headers, body: null }));
  };
  const write = async (req: Record<string, unknown>, value?: Uint8Array) => {
    const meta = encoder.encode(JSON.stringify({ version: 1, ...req }));
    const body = new Uint8Array(meta.byteLength + (value?.byteLength ?? 0));
    body.set(meta);
    if (value) body.set(value, meta.byteLength);
    const headers = new Headers({
      "cf-r2-metadata-size": String(meta.byteLength),
      "content-length": String(body.byteLength),
    });
    return answerOf(await engine.call(bucket, { method: "PUT", headers, body: once(body) }));
  };
  const all = { http: true, custom: true };
  /** parseObjectMetadata for a call that answers one object. */
  const objectOf = (action: string, a: R2Answer) => {
    if (a.error?.v4code === NOT_FOUND) return undefined;
    if (a.error?.v4code !== PRECONDITION_FAILED) throwIfError(action, a);
    return metaOf(a.meta, all);
  };

  const binding = {
    async head(key: string): Promise<R2Object | null> {
      const a = await read({ method: "head", object: String(key) });
      const m = objectOf("head", a);
      return m ? new R2Object(m, rangeOf(a.meta)) : null;
    },

    async get(
      key: string,
      options: {
        range?: { offset?: number; length?: number; suffix?: number } | Headers;
        onlyIf?: R2Conditional | Headers;
      } = {},
    ): Promise<R2ObjectBody | R2Object | null> {
      const req: Record<string, unknown> = { method: "get", object: String(key) };
      const onlyIf = onlyIfJson(conditionOf(options.onlyIf));
      if (onlyIf) req.onlyIf = onlyIf;
      const r = options.range;
      if (r instanceof Headers) {
        const h = r.get("range");
        if (h !== null) req.rangeHeader = h;
      } else if (r) {
        const range: Record<string, string> = {};
        if (r.offset !== undefined) {
          checkRangeNumber("range", "Starting offset", r.offset);
          range.offset = u64(r.offset);
        }
        if (r.length !== undefined) {
          checkRangeNumber("range", "Length", r.length);
          range.length = u64(r.length);
        }
        if (r.suffix !== undefined) {
          if (r.offset !== undefined) throw new TypeError("Suffix is incompatible with offset.");
          if (r.length !== undefined) throw new TypeError("Suffix is incompatible with length.");
          checkRangeNumber("suffix", "Suffix", r.suffix);
          range.suffix = u64(r.suffix);
        }
        req.range = range;
      }
      const a = await read(req);
      if (a.error?.v4code === PRECONDITION_FAILED) {
        await a.body?.cancel();
        return new R2Object(metaOf(a.meta, all), rangeOf(a.meta));
      }
      const m = objectOf("get", a);
      if (!m) return null;
      const bytes = new Uint8Array(await new Response(a.body).arrayBuffer());
      return new R2ObjectBody(m, bytes, rangeOf(a.meta));
    },

    async put(
      key: string,
      value: R2PutValue,
      options: {
        httpMetadata?: R2HTTPMetadata | Headers;
        customMetadata?: Record<string, string>;
        md5?: Hash;
        sha1?: Hash;
        sha256?: Hash;
        sha384?: Hash;
        sha512?: Hash;
        onlyIf?: R2Conditional | Headers;
        storageClass?: string;
      } = {},
    ): Promise<R2Object | null> {
      const req: Record<string, unknown> = { method: "put", object: String(key) };
      const onlyIf = onlyIfJson(conditionOf(options.onlyIf));
      if (onlyIf) req.onlyIf = onlyIf;
      let sentCustom: Record<string, string> = {};
      if (options.customMetadata) {
        sentCustom = Object.fromEntries(
          Object.entries(options.customMetadata).map(([k, v]) => [k, String(v)]),
        );
        req.customFields = customFieldsJson(sentCustom);
      }
      let sentHttp: R2HTTPMetadata = {};
      if (options.httpMetadata) {
        sentHttp = httpMetadataOf(options.httpMetadata);
        req.httpFields = httpFieldsJson(sentHttp);
      }
      let hashed = false;
      for (const [field, name, bytes] of HASH_FIELDS) {
        const v = options[field];
        if (v === undefined) continue;
        if (hashed) throw new TypeError("You cannot specify multiple hashing algorithms.");
        hashed = true;
        req[field] = hashJson(name, bytes, v, field === "md5");
      }
      if (options.storageClass !== undefined) req.storageClass = options.storageClass;
      const a = await write(req, await toBytes(value));
      if (a.error?.v4code === PRECONDITION_FAILED) return null;
      const m = objectOf("put", a);
      if (!m) return null;
      return new R2Object({ ...m, httpMetadata: sentHttp, customMetadata: sentCustom });
    },

    async createMultipartUpload(
      key: string,
      options: {
        httpMetadata?: R2HTTPMetadata | Headers;
        customMetadata?: Record<string, string>;
        storageClass?: string;
      } = {},
    ) {
      const req: Record<string, unknown> = { method: "createMultipartUpload", object: String(key) };
      if (options.customMetadata) req.customFields = customFieldsJson(options.customMetadata);
      if (options.httpMetadata)
        req.httpFields = httpFieldsJson(httpMetadataOf(options.httpMetadata));
      if (options.storageClass !== undefined) req.storageClass = options.storageClass;
      const a = await write(req);
      throwIfError("createMultipartUpload", a);
      return binding.resumeMultipartUpload(key, String(a.meta.uploadId));
    },

    resumeMultipartUpload(key: string, uploadId: string) {
      const object = String(key);
      const checkPart = (n: number) => {
        if (!(n >= 1 && n <= 10000))
          throw new TypeError(
            `Part number must be between 1 and 10000 (inclusive). Actual value was: ${n}`,
          );
      };
      return {
        key: object,
        uploadId,
        async uploadPart(partNumber: number, value: R2PutValue) {
          checkPart(partNumber);
          const a = await write(
            { method: "uploadPart", uploadId, partNumber, object },
            await toBytes(value),
          );
          throwIfError("uploadPart", a);
          return { partNumber, etag: String(a.meta.etag) };
        },
        async abort() {
          const a = await write({ method: "abortMultipartUpload", object, uploadId });
          throwIfError("abortMultipartUpload", a);
        },
        async complete(parts: { partNumber: number; etag: string }[]) {
          const published = parts.map((p) => {
            checkPart(p.partNumber);
            return { part: p.partNumber, etag: p.etag };
          });
          const a = await write({
            method: "completeMultipartUpload",
            object,
            uploadId,
            parts: published,
          });
          const m = objectOf("completeMultipartUpload", a);
          if (!m) throw new Error("completeMultipartUpload: no object");
          return new R2Object(m);
        },
      };
    },

    async delete(keys: string | string[]): Promise<void> {
      const req = Array.isArray(keys)
        ? { method: "delete", objects: keys.map(String) }
        : { method: "delete", object: String(keys) };
      const a = await write(req);
      if (a.error?.v4code === NOT_FOUND) return;
      throwIfError("delete", a);
    },

    async list(options?: R2ListOptions) {
      const req: Record<string, unknown> = { method: "list" };
      const expected = { http: false, custom: false };
      if (options) {
        if (options.limit !== undefined) req.limit = options.limit;
        if (options.prefix !== undefined) req.prefix = String(options.prefix);
        if (options.cursor !== undefined) req.cursor = String(options.cursor);
        if (options.delimiter !== undefined) req.delimiter = String(options.delimiter);
        if (options.startAfter !== undefined) req.startAfter = String(options.startAfter);
        if (options.include !== undefined) {
          req.include = options.include.map((f) => {
            if (f === "httpMetadata") {
              expected.http = true;
              return 0;
            }
            if (f === "customMetadata") {
              expected.custom = true;
              return 1;
            }
            throw new RangeError(`Unsupported include value ${f}`);
          });
        } else req.include = [];
      }
      req.newRuntime = true;
      const a = await read(req);
      throwIfError("list", a);
      const r = a.meta;
      const objects: R2Object[] = (r.objects ?? []).map(
        (o: unknown) => new R2Object(metaOf(o, expected)),
      );
      return {
        objects,
        truncated: Boolean(r.truncated),
        ...(r.cursor !== undefined ? { cursor: String(r.cursor) } : {}),
        delimitedPrefixes: (r.delimitedPrefixes ?? []).map(String),
      };
    },
  };
  return asR2Bucket(binding);
}
