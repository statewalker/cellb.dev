import { md5 } from "@noble/hashes/legacy.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { FilesApi } from "@statewalker/webrun-files";
import { ILLEGAL_INVOCATION, resourceType } from "../core/resource-type.js";
import { noteBodyLength, noteProxiedBody } from "../ws/body-length.js";

/**
 * The R2 binding (`env.BUCKET.get/put/head/delete/list`, conditional requests, multipart
 * uploads) on an R2Backend: a webrun-files FilesApi here, or celld's fleet bucket layout
 * (r2-celld.ts). Like celld — whose R2 bindings read and write objects directly in the fleet
 * bucket, not through a cell — the FilesApi backend keeps objects as files:
 *   {root}/objects/<encoded key>      the bytes
 *   {root}/meta/<encoded key>.json    key, size, etag (MD5; a multipart object has none), version,
 *                                     uploaded, metadata
 *   {root}/multipart/<uploadId>/      an open upload's description and parts, until complete or abort
 */
export interface R2HTTPMetadata {
  contentType?: string;
  contentLanguage?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  cacheControl?: string;
  cacheExpiry?: Date;
}

export interface StoredMeta {
  /** Hex MD5 of the bytes when the etag is something else (a store's own etag); "" for none. */
  md5?: string;
  key: string;
  size: number;
  etag: string;
  version: string;
  uploaded: number;
  httpMetadata: R2HTTPMetadata;
  customMetadata: Record<string, string>;
  /** The checksums R2 answers, in hex by name (`md5`, `sha1`…); without it, the MD5 above. */
  checksums?: Partial<Record<ChecksumName, string>>;
  storageClass?: string;
}

const CHECKSUM_NAMES = ["md5", "sha1", "sha256", "sha384", "sha512"] as const;
type ChecksumName = (typeof CHECKSUM_NAMES)[number];

const unhex = (h: string) =>
  new Uint8Array(h.match(/../g)?.map((b) => Number.parseInt(b, 16)) ?? []).buffer;

export class R2Object {
  // Declared, and serialized, in the order workerd's own R2Object lists its properties.
  readonly storageClass: string;
  readonly range?: { offset: number; length: number };
  readonly customMetadata: Record<string, string>;
  readonly httpMetadata: R2HTTPMetadata;
  readonly uploaded: Date;
  readonly checksums: Partial<Record<ChecksumName, ArrayBuffer>>;
  readonly httpEtag: string;
  readonly etag: string;
  readonly size: number;
  readonly version: string;
  readonly key: string;
  constructor(m: StoredMeta, range?: { offset: number; length: number }) {
    this.storageClass = m.storageClass ?? "Standard";
    if (range) this.range = range;
    this.customMetadata = { ...m.customMetadata };
    this.httpMetadata = { ...m.httpMetadata };
    this.uploaded = new Date(m.uploaded);
    // The MD5 of the bytes: recorded separately when the etag is not it (celld's bucket), and
    // "" when the object has none (a multipart object).
    const checksums: Partial<Record<ChecksumName, ArrayBuffer>> = {};
    if (m.checksums) {
      for (const name of CHECKSUM_NAMES)
        if (m.checksums[name]) checksums[name] = unhex(m.checksums[name]);
    } else {
      const md5 = m.md5 ?? m.etag;
      if (md5) checksums.md5 = unhex(md5);
    }
    this.checksums = checksums;
    this.httpEtag = `"${m.etag}"`;
    this.etag = m.etag;
    this.size = m.size;
    this.version = m.version;
    this.key = m.key;
  }
  /** The JSON form workerd gives an R2Object (r2-details project): checksums as hex. */
  toJSON() {
    const checksums: Partial<Record<ChecksumName, string>> = {};
    for (const name of CHECKSUM_NAMES) {
      const c = this.checksums[name];
      if (c) checksums[name] = bytesToHex(new Uint8Array(c));
    }
    return {
      storageClass: this.storageClass,
      ...(this.range ? { range: this.range } : {}),
      customMetadata: this.customMetadata,
      httpMetadata: this.httpMetadata,
      uploaded: this.uploaded.toISOString(),
      checksums,
      httpEtag: this.httpEtag,
      etag: this.etag,
      size: this.size,
      version: this.version,
      key: this.key,
    };
  }
  writeHttpMetadata(headers: Headers): void {
    const h = this.httpMetadata;
    if (h.contentType) headers.set("content-type", h.contentType);
    if (h.contentLanguage) headers.set("content-language", h.contentLanguage);
    if (h.contentDisposition) headers.set("content-disposition", h.contentDisposition);
    if (h.contentEncoding) headers.set("content-encoding", h.contentEncoding);
    if (h.cacheControl) headers.set("cache-control", h.cacheControl);
    if (h.cacheExpiry) headers.set("expires", new Date(h.cacheExpiry).toUTCString());
  }
}

export class R2ObjectBody extends R2Object {
  readonly #bytes: Uint8Array;
  #used = false;
  constructor(m: StoredMeta, bytes: Uint8Array, range?: { offset: number; length: number }) {
    super(m, range);
    this.#bytes = bytes;
  }
  get bodyUsed(): boolean {
    return this.#used;
  }
  /**
   * The object's bytes, a stream of known length from elsewhere: workerd's body is the R2
   * service's answer (R2GetBodyStream::tryGetLength), which its server sends with its
   * `Content-Length` once the handler is done (statewalker/cellb.dev#548).
   */
  get body(): ReadableStream<Uint8Array> {
    this.#used = true;
    const bytes = this.#bytes;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes.slice());
        c.close();
      },
    });
    noteBodyLength(body, bytes.byteLength);
    noteProxiedBody(body);
    return body;
  }
  #take(): Uint8Array {
    if (this.#used) throw new TypeError("Body has already been used");
    this.#used = true;
    return this.#bytes;
  }
  async arrayBuffer(): Promise<ArrayBuffer> {
    const b = this.#take();
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  }
  async bytes(): Promise<Uint8Array> {
    return this.#take().slice();
  }
  async text(): Promise<string> {
    return new TextDecoder().decode(this.#take());
  }
  async json<T = unknown>(): Promise<T> {
    return JSON.parse(await this.text()) as T;
  }
  async blob(): Promise<Blob> {
    return new Blob([this.#take() as BlobPart], { type: this.httpMetadata.contentType ?? "" });
  }
}

export type R2PutValue = ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null;

export interface R2ListOptions {
  limit?: number;
  prefix?: string;
  cursor?: string;
  delimiter?: string;
  startAfter?: string;
  include?: ("httpMetadata" | "customMetadata")[];
}

const enc = (key: string) => encodeURIComponent(key);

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

export async function toBytes(value: R2PutValue): Promise<Uint8Array> {
  if (value === null) return new Uint8Array();
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value))
    return new Uint8Array(
      value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength),
    );
  return new Uint8Array(await new Response(value as BodyInit).arrayBuffer());
}

export function httpMetadataOf(input: R2HTTPMetadata | Headers | undefined): R2HTTPMetadata {
  if (!input) return {};
  if (input instanceof Headers) {
    const m: R2HTTPMetadata = {};
    const map: [keyof R2HTTPMetadata, string][] = [
      ["contentType", "content-type"],
      ["contentLanguage", "content-language"],
      ["contentDisposition", "content-disposition"],
      ["contentEncoding", "content-encoding"],
      ["cacheControl", "cache-control"],
    ];
    for (const [k, h] of map) {
      const v = input.get(h);
      if (v !== null) (m as Record<string, string>)[k] = v;
    }
    const expires = input.get("expires");
    if (expires) m.cacheExpiry = new Date(expires);
    return m;
  }
  return { ...input };
}

/** R2 conditional request: an object or the equivalent HTTP headers. */
export interface R2Conditional {
  etagMatches?: string;
  etagDoesNotMatch?: string;
  uploadedBefore?: Date;
  uploadedAfter?: Date;
  secondsGranularity?: boolean;
}

export type Etag = { type: "wildcard" } | { type: "strong" | "weak"; value: string };
export interface Condition {
  etagMatches?: Etag[];
  etagDoesNotMatch?: Etag[];
  uploadedBefore?: number;
  uploadedAfter?: number;
  secondsGranularity: boolean;
}

/** workerd's parseConditionalEtagHeader: an If-Match / If-None-Match list. */
function parseEtagHeader(header: string): Etag[] {
  const out: Etag[] = [];
  let h = header;
  let commaRequired = false;
  for (;;) {
    h = h.replace(/^[ \t]+/, "");
    if (!h) return out;
    const c = h[0];
    if (c === ",") {
      h = h.slice(1);
      commaRequired = false;
      continue;
    }
    if (c === "*") {
      if (commaRequired)
        throw new Error(
          "Comma was expected to separate etags. Encountered a wildcard character '*' instead.",
        );
      return [{ type: "wildcard" }];
    }
    if (c !== "W" && c !== '"') return out;
    if (commaRequired)
      throw new Error(
        c === "W"
          ? "Comma was expected to separate etags. Encountered a weak quotation character 'W' instead. This would otherwise indicate the start of a new weak etag."
          : `Comma was expected to separate etags. Encountered a double quote character '"' instead. This would otherwise indicate the start of a new strong etag.`,
      );
    if (c === "W") {
      if (!(h.length > 2 && h[1] === "/" && h[2] === '"'))
        throw new Error("Weak etags must start with W/ and their value must be quoted");
      h = h.slice(3);
    } else h = h.slice(1);
    const q = h.indexOf('"');
    if (q < 0) throw new Error("Unclosed double quote for Etag");
    out.push({ type: c === "W" ? "weak" : "strong", value: h.slice(0, q) });
    h = h.slice(q + 1);
    commaRequired = true;
  }
}

/** An onlyIf, as workerd's binding unwraps it (an object or the equivalent HTTP headers). */
export function conditionOf(onlyIf: R2Conditional | Headers | undefined): Condition | undefined {
  if (!onlyIf) return undefined;
  if (onlyIf instanceof Headers) {
    const c: Condition = { secondsGranularity: true };
    const list = (name: string) => {
      const v = onlyIf.get(name);
      if (v === null) return undefined;
      const etags = parseEtagHeader(v);
      if (!etags.length) throw new Error(`Invalid ETag in ${name} header`);
      return etags;
    };
    c.etagMatches = list("if-match");
    c.etagDoesNotMatch = list("if-none-match");
    const date = (name: string) => {
      const v = onlyIf.get(name);
      return v === null ? undefined : new Date(v).getTime();
    };
    c.uploadedAfter = date("if-modified-since");
    c.uploadedBefore = date("if-unmodified-since");
    return c;
  }
  const single = (v: string | undefined): Etag[] | undefined => {
    if (v === undefined) return undefined;
    if (v.startsWith('"') && v.endsWith('"'))
      throw new TypeError(`Conditional ETag should not be wrapped in quotes (${v}).`);
    return v === "*" ? [{ type: "wildcard" }] : [{ type: "strong", value: v }];
  };
  return {
    etagMatches: single(onlyIf.etagMatches),
    etagDoesNotMatch: single(onlyIf.etagDoesNotMatch),
    uploadedBefore:
      onlyIf.uploadedBefore === undefined ? undefined : new Date(onlyIf.uploadedBefore).getTime(),
    uploadedAfter:
      onlyIf.uploadedAfter === undefined ? undefined : new Date(onlyIf.uploadedAfter).getTime(),
    secondsGranularity: onlyIf.secondsGranularity ?? false,
  };
}

/**
 * Whether an object passes a condition, as R2's gateway decides (RFC 7232, section 6): workerd's
 * r2.js `passes`, after Miniflare's `_testR2Conditional`. No object: only a match fails.
 */
function conditionHolds(c: Condition | undefined, m: StoredMeta | undefined): boolean {
  if (!c) return true;
  const matches = c.etagMatches?.length ? c.etagMatches : undefined;
  const noneMatch = c.etagDoesNotMatch?.length ? c.etagDoesNotMatch : undefined;
  if (!m) return matches === undefined && c.uploadedAfter === undefined;
  const has = (list: Etag[], weak: boolean) =>
    list.some(
      (e) => e.type === "wildcard" || (e.value === m.etag && (e.type === "strong" || weak)),
    );
  const t = (ms: number) => (c.secondsGranularity ? Math.floor(ms / 1000) * 1000 : ms);
  const ifMatch = matches === undefined || has(matches, false);
  const ifNoneMatch = noneMatch === undefined || !has(noneMatch, true);
  const uploaded = t(m.uploaded);
  const ifModifiedSince =
    c.uploadedAfter === undefined ||
    t(c.uploadedAfter) < uploaded ||
    (noneMatch !== undefined && ifNoneMatch);
  const ifUnmodifiedSince =
    c.uploadedBefore === undefined ||
    uploaded < t(c.uploadedBefore) ||
    (matches !== undefined && ifMatch);
  return ifMatch && ifNoneMatch && ifModifiedSince && ifUnmodifiedSince;
}

/**
 * Where an R2 binding keeps objects: a FilesApi (cellb's own layout) or a celld bucket
 * (`r2/<bucket>/<key>` with celld's `celld-r2` record — r2-celld.ts).
 */
export interface R2Backend {
  meta(key: string): Promise<StoredMeta | undefined>;
  body(key: string): Promise<Uint8Array | undefined>;
  /** Stores the object; the backend decides etag, version and upload time. No md5: multipart. */
  write(
    key: string,
    bytes: Uint8Array,
    m: { httpMetadata: R2HTTPMetadata; customMetadata: Record<string, string>; md5?: string },
  ): Promise<StoredMeta>;
  remove(key: string): Promise<void>;
  keys(): Promise<string[]>;
  /** Scratch space for multipart uploads. */
  scratch: {
    write(path: string, bytes: Uint8Array): Promise<void>;
    read(path: string): Promise<Uint8Array | undefined>;
    removeDir(path: string): Promise<void>;
  };
}

export function filesR2Backend(files: FilesApi, root: string): R2Backend {
  // The empty key's bytes: `objects/` is the directory (no other key encodes to `%empty`).
  const objectPath = (key: string) => `${root}/objects/${enc(key) || "%empty"}`;
  const metaPath = (key: string) => `${root}/meta/${enc(key)}.json`;
  return {
    async meta(key) {
      const raw = await readAll(files, metaPath(key));
      return raw ? (JSON.parse(new TextDecoder().decode(raw)) as StoredMeta) : undefined;
    },
    body: (key) => readAll(files, objectPath(key)),
    async write(key, bytes, m) {
      const version = crypto.randomUUID().replace(/-/g, "");
      const meta: StoredMeta = {
        ...(m.md5 === undefined && { md5: "" }),
        key,
        size: bytes.byteLength,
        etag: m.md5 ?? version,
        version,
        uploaded: Date.now(),
        httpMetadata: m.httpMetadata,
        customMetadata: m.customMetadata,
      };
      await files.write(objectPath(key), [bytes]);
      await files.write(metaPath(key), [new TextEncoder().encode(JSON.stringify(meta))]);
      return meta;
    },
    async remove(key) {
      await files.remove(metaPath(key));
      await files.remove(objectPath(key));
    },
    async keys() {
      const keys: string[] = [];
      if (await files.exists(`${root}/meta`))
        for await (const f of files.list(`${root}/meta`)) {
          const name = f.path.split("/").pop() ?? "";
          if (f.kind === "file" && name.endsWith(".json"))
            keys.push(decodeURIComponent(name.slice(0, -5)));
        }
      return keys;
    },
    scratch: {
      write: (path, bytes) => files.write(`${root}/multipart/${path}`, [bytes]).then(() => {}),
      read: (path) => readAll(files, `${root}/multipart/${path}`),
      removeDir: (path) => files.remove(`${root}/multipart/${path}`).then(() => {}),
    },
  };
}

export function r2Bucket(files: FilesApi, root: string, binding = "BUCKET") {
  return r2BucketOn(filesR2Backend(files, root), binding);
}

/**
 * R2's errors as workerd's R2 server (`src/workerd/server/r2/r2.js`, after Miniflare's
 * simulator) gives them, and its binding throws them: `<op>: <message> (<v4 code>)`.
 */
const R2_ERRORS = {
  EntityTooLarge: [100100, "Your proposed upload exceeds the maximum allowed object size."],
  MetadataTooLarge: [10012, "Your metadata headers exceed the maximum allowed metadata size."],
  InvalidObjectName: [10020, "The specified object name is not valid."],
  InvalidMaxKeys: [10022, "MaxKeys params must be positive integer <= 1000."],
  NoSuchUpload: [10024, "The specified multipart upload does not exist."],
  InvalidPart: [10025, "One or more of the specified parts could not be found."],
  BadDigest: [10037, ""],
  InvalidRange: [10039, "The requested range is not satisfiable"],
} as const;

function r2Error(op: string, name: keyof typeof R2_ERRORS, message?: string): Error {
  const [code, text] = R2_ERRORS[name];
  return new Error(`${op}: ${message ?? text} (${code})`);
}

const MAX_KEY = 1024;
const MAX_VALUE = 5 * 1024 * 1024 * 1024 - 5 * 1024 * 1024;
const MAX_METADATA = 8192;
const MAX_LIST = 1000;

/** customMetadata's size as R2 counts it: a string with a character from U+0100 counts twice. */
function metadataSize(custom: Record<string, string>): number {
  const len = (v: string) => ([...v].some((c) => c.charCodeAt(0) >= 256) ? v.length * 2 : v.length);
  return Object.entries(custom).reduce((n, [k, v]) => n + len(k) + len(String(v)), 0);
}

const CHECKSUMS = [
  ["sha1", "SHA-1"],
  ["sha256", "SHA-256"],
  ["sha384", "SHA-384"],
  ["sha512", "SHA-512"],
] as const;

const hexOf = (v: string | ArrayBuffer | ArrayBufferView) =>
  typeof v === "string"
    ? v.toLowerCase()
    : bytesToHex(
        v instanceof ArrayBuffer
          ? new Uint8Array(v)
          : new Uint8Array(v.buffer, v.byteOffset, v.byteLength),
      );

/** The methods of an R2 binding, as workerd's `R2Bucket` declares them (api/r2-bucket.h). */
const R2_METHODS = [
  "head",
  "get",
  "put",
  "createMultipartUpload",
  "resumeMultipartUpload",
  "delete",
  "list",
] as const;
type R2BucketMethods = Record<(typeof R2_METHODS)[number], (...args: never[]) => unknown>;

const bucketMethods = new WeakMap<object, R2BucketMethods>();

/**
 * workerd's `R2Bucket` (api/r2-bucket.h): not constructible (`Illegal constructor`), its methods
 * on its prototype, each refusing a `this` that is no bucket as jsg does.
 */
export const R2Bucket = Object.values({
  // biome-ignore lint/complexity/useArrowFunction: a constructor, which `new` must reach
  R2Bucket: function (): never {
    throw new TypeError("Illegal constructor");
  },
})[0] as unknown as { prototype: object };
for (const name of R2_METHODS)
  Object.defineProperty(R2Bucket.prototype, name, {
    value: {
      [name](this: unknown, ...args: never[]): unknown {
        const methods = bucketMethods.get(this as object);
        if (!methods) throw new TypeError(ILLEGAL_INVOCATION);
        return methods[name](...args);
      },
    }[name],
    writable: true,
    configurable: true,
  });
resourceType(R2Bucket, "R2Bucket");

/**
 * An R2 binding over `methods`: an `R2Bucket` with no own properties, as Worker code reads
 * workerd's (`[object R2Bucket]`), whose methods are `methods`'.
 */
export function asR2Bucket<T extends R2BucketMethods>(methods: T): T {
  const bucket = Object.create(R2Bucket.prototype) as T;
  bucketMethods.set(bucket, methods);
  return bucket;
}

export function r2BucketOn(backend: R2Backend, _binding = "BUCKET") {
  const readMeta = (key: string) => backend.meta(key);
  // workerd's r2.js `key()`: at most 1024 UTF-8 bytes (an empty key is a key), and no `.` or
  // `..` segment.
  const checkKey = (key: string, op = "get") => {
    const k = String(key);
    if (
      new TextEncoder().encode(k).byteLength > MAX_KEY ||
      k.split("/").some((s) => s === "." || s === "..")
    )
      throw r2Error(op, "InvalidObjectName");
  };

  const methods = {
    async head(key: string): Promise<R2Object | null> {
      checkKey(key, "head");
      const m = await readMeta(key);
      return m ? new R2Object(m, { offset: 0, length: m.size }) : null;
    },

    async get(
      key: string,
      options: {
        range?: { offset?: number; length?: number; suffix?: number } | Headers;
        onlyIf?: R2Conditional | Headers;
      } = {},
    ): Promise<R2ObjectBody | R2Object | null> {
      checkKey(key, "get");
      const m = await readMeta(key);
      if (!m) return null;
      // A failed condition returns the object's metadata without a body, all of it its range.
      if (!conditionHolds(conditionOf(options.onlyIf), m))
        return new R2Object(m, { offset: 0, length: m.size });
      const bytes = (await backend.body(key)) ?? new Uint8Array();
      const size = bytes.byteLength;
      // r2.js's toRange: a Range header it cannot use, or one past the end, reads all of it.
      let first: number | undefined;
      let last: number | undefined;
      let suffix: number | undefined;
      const r = options.range;
      if (r instanceof Headers) {
        const h = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(r.get("range") ?? "");
        if (h && !(h[1] === "" && h[2] === "") && !(h[1] === "" && Number(h[2]) === 0)) {
          if (h[1] === "") suffix = Number(h[2]);
          else if (h[2] === "" || Number(h[1]) <= Number(h[2])) {
            first = Number(h[1]);
            last = h[2] === "" ? undefined : Number(h[2]);
          }
          if (first !== undefined && first >= size) first = last = undefined;
        }
      } else if (r) {
        if (r.suffix !== undefined) {
          if (!(r.suffix > 0)) throw r2Error("get", "InvalidRange");
          suffix = r.suffix;
        } else if (r.offset !== undefined || r.length !== undefined) {
          if (r.length !== undefined && !(r.length > 0)) throw r2Error("get", "InvalidRange");
          first = r.offset ?? 0;
          last = r.length === undefined ? undefined : first + r.length - 1;
          // Past the end: none of it at the end, else not satisfiable.
          if (first >= size) {
            if (first !== size) throw r2Error("get", "InvalidRange");
            return new R2ObjectBody(m, new Uint8Array(), { offset: size, length: 0 });
          }
        }
      }
      let offset = 0;
      let end = size;
      if (suffix !== undefined) offset = Math.max(0, size - suffix);
      else if (first !== undefined) {
        offset = first;
        end = last === undefined ? size : Math.min(size, last + 1);
      }
      // A full read reports the whole object as its range (workerd behaviour).
      return new R2ObjectBody(m, bytes.slice(offset, end), { offset, length: end - offset });
    },

    async put(
      key: string,
      value: R2PutValue,
      options: {
        httpMetadata?: R2HTTPMetadata | Headers;
        customMetadata?: Record<string, string>;
        md5?: string | ArrayBuffer;
        sha1?: string | ArrayBuffer;
        sha256?: string | ArrayBuffer;
        sha384?: string | ArrayBuffer;
        sha512?: string | ArrayBuffer;
        onlyIf?: R2Conditional | Headers;
      } = {},
    ): Promise<R2Object | null> {
      checkKey(key, "put");
      const customMetadata = { ...options.customMetadata };
      if (metadataSize(customMetadata) > MAX_METADATA) throw r2Error("put", "MetadataTooLarge");
      // A refused condition stores nothing and returns null.
      if (options.onlyIf && !conditionHolds(conditionOf(options.onlyIf), await readMeta(key)))
        return null;
      const bytes = await toBytes(value);
      if (bytes.byteLength > MAX_VALUE) throw r2Error("put", "EntityTooLarge");
      const etag = bytesToHex(md5(bytes));
      // The checksums a put names must be the body's (r2.js `checked`).
      const badDigest = (name: string, given: string, got: string) =>
        r2Error(
          "put",
          "BadDigest",
          `The ${name} checksum you specified did not match what we received.\nYou provided a ${name} checksum with value: ${given}\nActual ${name} was: ${got}`,
        );
      if (options.md5 !== undefined && hexOf(options.md5) !== etag)
        throw badDigest("MD5", hexOf(options.md5), etag);
      for (const [field, name] of CHECKSUMS) {
        const given = options[field];
        if (given === undefined) continue;
        const got = bytesToHex(
          new Uint8Array(await crypto.subtle.digest(name, bytes as BufferSource)),
        );
        if (hexOf(given) !== got) throw badDigest(name, hexOf(given), got);
      }
      const meta = await backend.write(key, bytes, {
        httpMetadata: httpMetadataOf(options.httpMetadata),
        customMetadata,
        md5: etag,
      });
      return new R2Object(meta);
    },

    async createMultipartUpload(
      key: string,
      options: {
        httpMetadata?: R2HTTPMetadata | Headers;
        customMetadata?: Record<string, string>;
      } = {},
    ) {
      checkKey(key, "createMultipartUpload");
      if (metadataSize({ ...options.customMetadata }) > MAX_METADATA)
        throw r2Error("createMultipartUpload", "MetadataTooLarge");
      const uploadId = crypto.randomUUID().replace(/-/g, "");
      await backend.scratch.write(
        `${uploadId}/upload.json`,
        new TextEncoder().encode(
          JSON.stringify({
            key,
            httpMetadata: httpMetadataOf(options.httpMetadata),
            customMetadata: options.customMetadata ?? {},
          }),
        ),
      );
      return this.resumeMultipartUpload(key, uploadId);
    },

    /** A handle on an open upload; parts live under {root}/multipart/{uploadId}/ until complete or abort. */
    resumeMultipartUpload(key: string, uploadId: string) {
      const dir = uploadId;
      const info = async (op: string) => {
        const raw = await backend.scratch.read(`${dir}/upload.json`);
        if (!raw) throw r2Error(op, "NoSuchUpload");
        return JSON.parse(new TextDecoder().decode(raw)) as {
          key: string;
          httpMetadata: R2HTTPMetadata;
          customMetadata: Record<string, string>;
        };
      };
      return {
        key,
        uploadId,
        async uploadPart(partNumber: number, value: R2PutValue) {
          if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10_000)
            throw new Error("uploadPart: part number must be between 1 and 10000");
          await info("uploadPart");
          const bytes = await toBytes(value);
          const etag = bytesToHex(md5(bytes));
          await backend.scratch.write(`${dir}/${String(partNumber).padStart(5, "0")}.part`, bytes);
          return { partNumber, etag };
        },
        async abort() {
          await backend.scratch.removeDir(dir);
        },
        async complete(parts: { partNumber: number; etag: string }[]) {
          const u = await info("completeMultipartUpload");
          const chunks: Uint8Array[] = [];
          for (const p of parts) {
            const bytes = await backend.scratch.read(
              `${dir}/${String(p.partNumber).padStart(5, "0")}.part`,
            );
            if (!bytes || bytesToHex(md5(bytes)) !== p.etag)
              throw r2Error("completeMultipartUpload", "InvalidPart");
            chunks.push(bytes);
          }
          const total = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
          let o = 0;
          for (const c of chunks) {
            total.set(c, o);
            o += c.byteLength;
          }
          // A multipart object has no MD5 checksum (celld, Cloudflare).
          const meta = await backend.write(u.key, total, {
            httpMetadata: u.httpMetadata,
            customMetadata: u.customMetadata,
          });
          await backend.scratch.removeDir(dir);
          return new R2Object(meta);
        },
      };
    },

    async delete(keys: string | string[]): Promise<void> {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const key of list) checkKey(key, "delete");
      for (const key of list) await backend.remove(key);
    },

    async list(options: R2ListOptions = {}) {
      const limit = options.limit ?? MAX_LIST;
      if (!(limit >= 1 && limit <= MAX_LIST)) throw r2Error("list", "InvalidMaxKeys");
      const keys = (await backend.keys()).sort();
      const after = options.cursor ?? options.startAfter;
      const prefixes = new Set<string>();
      const objects: R2Object[] = [];
      let last: string | undefined;
      let truncated = false;
      for (const key of keys) {
        if (options.prefix && !key.startsWith(options.prefix)) continue;
        if (after !== undefined && key <= after) continue;
        if (options.delimiter) {
          const rest = key.slice(options.prefix?.length ?? 0);
          const i = rest.indexOf(options.delimiter);
          if (i >= 0) {
            prefixes.add((options.prefix ?? "") + rest.slice(0, i + options.delimiter.length));
            continue;
          }
        }
        if (objects.length === limit) {
          truncated = true;
          break;
        }
        const m = await readMeta(key);
        if (!m) continue;
        const include = options.include ?? [];
        if (!include.includes("httpMetadata")) m.httpMetadata = {};
        if (!include.includes("customMetadata")) m.customMetadata = {};
        objects.push(new R2Object(m));
        last = key;
      }
      return {
        objects,
        truncated,
        cursor: truncated ? last : undefined,
        delimitedPrefixes: [...prefixes].sort(),
      };
    },
  };
  return asR2Bucket(methods);
}
