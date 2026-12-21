import { md5 } from "@noble/hashes/legacy.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import {
  type ObjectAttributes,
  type ObjectStore,
  ObjectStoreRefusal,
  PreconditionFailedError,
  type StoredObject as StoreObject,
} from "../bucket/object-store.js";
import {
  type BucketStore,
  type Content,
  compareUtf8,
  type Guard,
  type Range,
  Refused,
  rangeOf,
  type StoredObject,
  type Written,
} from "./r2-blobs.js";

/**
 * A `bucket` service's objects in a cluster's bucket, as workerd v1.20261217.1 keeps them there
 * (cluster/bucket.rs's `Bucket` at `<cluster prefix>v1/services/<path>/`, cluster.rs `services`):
 * each object is the bucket's object `<prefix><key>`, its bytes as they are, its content headers
 * the bucket's own and its user metadata the bucket's user metadata (S3's `x-amz-meta-<name>`),
 * its version the bucket's ETag (what a write's `If-Match` names, as S3's dialect fences on it),
 * its etag S3's, or the bytes' MD5 on a store whose ETags are none (workerd's memory store's).
 * So every node of the cluster reads what any one wrote, workerd's nodes too.
 *
 * The store (`ObjectStore`) writes and reads a body whole. A HEAD and a listing's entries read
 * the objects they describe. Multipart uploads (R2's, and a PUT over 8 MiB) are S3's own on a
 * store that makes them (`ObjectStore.uploads`: an S3 bucket), as workerd's S3 client makes
 * them, so an upload one runtime began another goes on with. On any other store (memory, files,
 * IndexedDB: none a workerd node reads) a PUT is one write at any size (`partSize`), and an
 * upload is kept as workerd keeps one on Azure (azure_uploads.rs), outside any directory the
 * cluster or an R2 bucket lists: its record and parts below `<uploads><MD5 of the key>/<ID>/`,
 * and once complete, S3's etag of a multipart object in the metadata `workerdetag`.
 */
export class ObjectStoreBucket implements BucketStore {
  /** A store without S3's uploads writes a PUT whole; one with them, over 8 MiB in parts. */
  readonly partSize: number | undefined;
  /** Where uploads are kept on a store without S3's: beside `prefix`, `<path>.uploads/`. */
  readonly uploads: string;

  readonly store: ObjectStore;
  /** The directory of the bucket the objects are in: `<services>/<path>/`. */
  readonly prefix: string;

  constructor(store: ObjectStore, prefix: string) {
    if (!prefix.endsWith("/")) throw new Error(`${prefix}: not a directory`);
    this.store = store;
    this.prefix = prefix;
    this.partSize = store.uploads ? undefined : Number.POSITIVE_INFINITY;
    this.uploads = `${prefix.slice(0, -1)}.uploads/`;
  }

  async open(): Promise<void> {}

  /**
   * An object's etag, as workerd's `bucket` service answers it: S3's (the MD5 of an object
   * written in one request), else the bytes' MD5, as workerd's memory store answers it (the
   * etags of the other stores are no MD5s: a counter, a random token).
   */
  #etagOf(version: string, body: Uint8Array): string {
    return this.store.uploads ? unquote(version) : bytesToHex(md5(body));
  }

  #object(o: StoreObject): StoredObject {
    const headers: Content = {};
    const a = o.attrs ?? {};
    if (a.contentType !== undefined) headers["content-type"] = a.contentType;
    if (a.contentLanguage !== undefined) headers["content-language"] = a.contentLanguage;
    if (a.contentDisposition !== undefined) headers["content-disposition"] = a.contentDisposition;
    if (a.contentEncoding !== undefined) headers["content-encoding"] = a.contentEncoding;
    if (a.cacheControl !== undefined) headers["cache-control"] = a.cacheControl;
    const metadata = Object.entries(a.metadata ?? {}).map(([k, v]): [string, string] => [
      k.toLowerCase(),
      v,
    ]);
    // An object completed from parts on a store without S3's uploads: S3's etag, kept beside.
    const etag = metadata.find(([k]) => k === ETAG_METADATA)?.[1];
    return {
      size: o.body.byteLength,
      version: o.etag,
      etag: etag ?? this.#etagOf(o.etag, o.body),
      modified: o.modifiedMs ?? Date.now(),
      headers,
      metadata: metadata.filter(([k]) => k !== ETAG_METADATA),
    };
  }

  async head(key: string): Promise<StoredObject | undefined> {
    const o = await this.store.get(this.prefix + key);
    return o ? this.#object(o) : undefined;
  }

  async read(key: string, range: Range | undefined) {
    const o = await this.store.get(this.prefix + key);
    if (!o) return undefined;
    const object = this.#object(o);
    let offset = 0;
    let length = object.size;
    if (range) {
      const r = rangeOf(range, object.size);
      if (!r) throw new Refused(416, "InvalidRange", `GET ${key}`);
      [offset, length] = r;
    }
    return {
      object,
      range: range ? ([offset, length] as [number, number]) : undefined,
      length,
      body: new ReadableStream<Uint8Array>({
        start(c) {
          if (length) c.enqueue(o.body.subarray(offset, offset + length));
          c.close();
        },
      }),
    };
  }

  async page(
    prefix: string,
    startAfter: string | undefined,
    delimiter: string | undefined,
    max: number,
    token: string | undefined,
  ) {
    const after = [startAfter, token]
      .filter((v): v is string => v !== undefined)
      .sort(compareUtf8)
      .at(-1);
    const keys = (await this.store.list(this.prefix + prefix))
      .map((k) => k.slice(this.prefix.length))
      .sort(compareUtf8);
    const page = {
      entries: [] as { key: string; o: StoredObject }[],
      prefixes: [] as string[],
      token: null as string | null,
    };
    let last: string | undefined;
    for (const key of keys) {
      if (after !== undefined && compareUtf8(key, after) <= 0) continue;
      const rest = key.slice(prefix.length);
      const at = delimiter ? rest.indexOf(delimiter) : -1;
      const common = at >= 0 ? `${prefix}${rest.slice(0, at + delimiter!.length)}` : undefined;
      if (
        common !== undefined &&
        ((after !== undefined && compareUtf8(common, after) <= 0) || last === common)
      )
        continue;
      if (page.entries.length + page.prefixes.length === max) {
        page.token = last ?? null;
        break;
      }
      if (common !== undefined) {
        page.prefixes.push(common);
        last = common;
        continue;
      }
      const o = await this.store.get(this.prefix + key);
      if (!o) continue; // deleted since it was listed
      page.entries.push({ key, o: this.#object(o) });
      last = key;
    }
    return page;
  }

  async write(
    key: string,
    body: Uint8Array,
    guard: Guard | undefined,
    headers: Content,
    metadata: [string, string][],
  ): Promise<Written | undefined> {
    let version: string;
    try {
      version = await refusals(() =>
        this.store.put(
          this.prefix + key,
          body,
          guard === undefined
            ? undefined
            : guard === "absent"
              ? { ifNoneMatch: "*" }
              : { ifMatch: guard.match },
          attrsOf(headers, metadata),
        ),
      );
    } catch (e) {
      if (e instanceof PreconditionFailedError) return undefined;
      throw e;
    }
    return { version, etag: this.#etagOf(version, body), modified: Date.now() };
  }

  // ---- Multipart uploads: S3's (`store.uploads`), else kept in the bucket --------------------

  async begin(key: string, headers: Content, metadata: [string, string][]): Promise<string> {
    const attrs = attrsOf(headers, metadata);
    const s3 = this.store.uploads;
    if (s3) return refusals(() => s3.begin(this.prefix + key, attrs));
    const id = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
    // The record: the object's attributes, and its key (an ID given with another key finds no
    // upload, as its directory is named by the key's MD5).
    await this.store.put(
      `${this.#upload(key, id)}record`,
      utf8.encode(key),
      { ifNoneMatch: "*" },
      attrs,
    );
    return id;
  }

  async part(key: string, upload: string, n: number, body: Uint8Array): Promise<string> {
    if (!(Number.isInteger(n) && n >= 1 && n <= MAX_PARTS))
      throw new Refused(400, "InvalidArgument", `PART ${key}`);
    const s3 = this.store.uploads;
    if (s3) return refusals(() => s3.part(this.prefix + key, upload, n, body));
    await this.#record(key, upload, "PART");
    const etag = bytesToHex(md5(body));
    await this.store.put(`${this.#upload(key, upload)}${n}`, body, undefined, {
      metadata: { [ETAG_METADATA]: etag },
    });
    return etag;
  }

  async complete(key: string, upload: string, parts: [number, string][]): Promise<Written> {
    const s3 = this.store.uploads;
    if (s3) {
      const version = await refusals(() => s3.complete(this.prefix + key, upload, parts));
      return { version, etag: unquote(version), modified: Date.now() };
    }
    const what = `COMPLETE ${key}`;
    const record = await this.#record(key, upload, "COMPLETE");
    if (parts.length === 0) throw new Refused(400, "MalformedXML", what);
    for (let i = 1; i < parts.length; i++)
      if (parts[i - 1][0] >= parts[i][0]) throw new Refused(400, "InvalidPartOrder", what);
    const chosen: { body: Uint8Array; etag: string }[] = [];
    for (const [i, [n, etag]] of parts.entries()) {
      const part = await this.store.get(`${this.#upload(key, upload)}${n}`);
      const md5hex = part && partEtag(part);
      if (!part || md5hex !== unquote(etag)) throw new Refused(400, "InvalidPart", what);
      if (i + 1 < parts.length && part.body.byteLength < MIN_PART)
        throw new Refused(400, "EntityTooSmall", what);
      chosen.push({ body: part.body, etag: md5hex });
    }
    // S3's etag of a multipart object: the MD5 of the parts' MD5s, and their count.
    const etag = `${bytesToHex(md5(concat(chosen.map((p) => hexToBytes(p.etag)))))}-${parts.length}`;
    const attrs: ObjectAttributes = {
      ...record.attrs,
      metadata: { ...record.attrs?.metadata, [ETAG_METADATA]: etag },
    };
    const version = await this.store.put(
      this.prefix + key,
      concat(chosen.map((p) => p.body)),
      undefined,
      attrs,
    );
    await this.#forget(key, upload);
    return { version, etag, modified: Date.now() };
  }

  async abort(key: string, upload: string): Promise<void> {
    const s3 = this.store.uploads;
    if (s3) return refusals(() => s3.abort(this.prefix + key, upload));
    await this.#record(key, upload, "ABORT");
    await this.#forget(key, upload);
  }

  async parts(
    key: string,
    upload: string,
  ): Promise<{ part: number; etag: string; size: number }[]> {
    const s3 = this.store.uploads;
    if (s3) return refusals(() => s3.parts(this.prefix + key, upload));
    await this.#record(key, upload, "PARTS");
    const dir = this.#upload(key, upload);
    const out: { part: number; etag: string; size: number }[] = [];
    for (const k of await this.store.list(dir)) {
      const n = Number(k.slice(dir.length));
      if (!Number.isInteger(n) || n < 1) continue; // the record
      const part = await this.store.get(k);
      if (part) out.push({ part: n, etag: partEtag(part), size: part.body.byteLength });
    }
    return out.sort((a, b) => a.part - b.part);
  }

  /** The directory of upload `id` of `key`, on a store without S3's uploads. */
  #upload(key: string, id: string): string {
    return `${this.uploads}${bytesToHex(md5(utf8.encode(this.prefix + key)))}/${id}/`;
  }

  async #record(key: string, upload: string, call: string): Promise<StoreObject> {
    const record = /^[0-9a-f]{32}$/.test(upload)
      ? await this.store.get(`${this.#upload(key, upload)}record`)
      : undefined;
    if (!record) throw new Refused(404, "NoSuchUpload", `${call} ${key}`);
    return record;
  }

  /** Drops an upload's parts, then its record. */
  async #forget(key: string, upload: string): Promise<void> {
    const dir = this.#upload(key, upload);
    const keys = await this.store.list(dir);
    for (const k of keys) if (k !== `${dir}record`) await this.store.delete(k);
    await this.store.delete(`${dir}record`);
  }

  async delete(key: string): Promise<void> {
    await this.store.delete(this.prefix + key);
  }
}

/** The metadata of an object completed from parts that holds S3's etag (azure_uploads.rs). */
const ETAG_METADATA = "workerdetag";
/** S3's least size of a part but the last, and most parts of an upload. */
const MIN_PART = 5 << 20;
const MAX_PARTS = 10_000;
const utf8 = new TextEncoder();

const unquote = (etag: string) => etag.replace(/^(W\/)?"+|"+$/g, "");

/** A part's etag: its MD5, as written beside it. */
const partEtag = (part: StoreObject) =>
  part.attrs?.metadata?.[ETAG_METADATA] ?? bytesToHex(md5(part.body));

/** The bucket's attributes of an object of these content headers and user metadata. */
function attrsOf(headers: Content, metadata: [string, string][]): ObjectAttributes | undefined {
  const attrs: ObjectAttributes = {};
  if (headers["content-type"] !== undefined) attrs.contentType = headers["content-type"];
  if (headers["content-language"] !== undefined)
    attrs.contentLanguage = headers["content-language"];
  if (headers["content-disposition"] !== undefined)
    attrs.contentDisposition = headers["content-disposition"];
  if (headers["content-encoding"] !== undefined)
    attrs.contentEncoding = headers["content-encoding"];
  if (headers["cache-control"] !== undefined) attrs.cacheControl = headers["cache-control"];
  if (metadata.length) attrs.metadata = Object.fromEntries(metadata);
  return Object.keys(attrs).length ? attrs : undefined;
}

/** A store's refusal as the `bucket` service answers it: its status and code. */
async function refusals<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof ObjectStoreRefusal) throw new Refused(e.status, e.code, e.message);
    throw e;
  }
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}
