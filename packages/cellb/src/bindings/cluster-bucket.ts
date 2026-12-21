import {
  type ObjectAttributes,
  type ObjectStore,
  PreconditionFailedError,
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
 * (cluster/bucket.rs's `Bucket` at `<cluster prefix>services/<path>/`, cluster.rs `services`):
 * each object is the bucket's object `<prefix><key>`, its bytes as they are, its content headers
 * the bucket's own and its user metadata the bucket's user metadata (S3's `x-amz-meta-<name>`),
 * its version the bucket's ETag (what a write's `If-Match` names, as S3's dialect fences on it).
 * So every node of the cluster reads what any one wrote, workerd's nodes too.
 *
 * The store (`ObjectStore`) writes and reads a body whole: a PUT is one write at any size
 * (`partSize`), where workerd's S3 client sends one over 8 MiB as a multipart upload of the same
 * bytes. A HEAD and a listing's entries read the objects they describe. The multipart API
 * (`?uploads`) is not served: the KV service, this store's user, never calls it.
 */
export class ObjectStoreBucket implements BucketStore {
  readonly partSize = Number.POSITIVE_INFINITY;

  constructor(
    readonly store: ObjectStore,
    /** The directory of the bucket the objects are in: `services/<path>/`. */
    readonly prefix: string,
  ) {
    if (prefix !== "" && !prefix.endsWith("/")) throw new Error(`${prefix}: not a directory`);
  }

  async open(): Promise<void> {}

  #object(o: Awaited<ReturnType<ObjectStore["get"]>> & {}): StoredObject {
    const headers: Content = {};
    const a = o.attrs ?? {};
    if (a.contentType !== undefined) headers["content-type"] = a.contentType;
    if (a.contentLanguage !== undefined) headers["content-language"] = a.contentLanguage;
    if (a.contentDisposition !== undefined) headers["content-disposition"] = a.contentDisposition;
    if (a.contentEncoding !== undefined) headers["content-encoding"] = a.contentEncoding;
    if (a.cacheControl !== undefined) headers["cache-control"] = a.cacheControl;
    return {
      size: o.body.byteLength,
      version: o.etag,
      etag: o.etag.replace(/^"(.*)"$/, "$1"),
      modified: o.modifiedMs ?? Date.now(),
      headers,
      metadata: Object.entries(a.metadata ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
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
    let version: string;
    try {
      version = await this.store.put(
        this.prefix + key,
        body,
        guard === undefined
          ? undefined
          : guard === "absent"
            ? { ifNoneMatch: "*" }
            : { ifMatch: guard.match },
        Object.keys(attrs).length ? attrs : undefined,
      );
    } catch (e) {
      if (e instanceof PreconditionFailedError) return undefined;
      throw e;
    }
    return { version, etag: version.replace(/^"(.*)"$/, "$1"), modified: Date.now() };
  }

  #unsupported(key: string): never {
    throw new Refused(501, "NotImplemented", `multipart uploads of ${key}`);
  }
  async begin(key: string): Promise<string> {
    this.#unsupported(key);
  }
  async part(key: string): Promise<string> {
    this.#unsupported(key);
  }
  async complete(key: string): Promise<Written> {
    this.#unsupported(key);
  }
  async abort(key: string): Promise<void> {
    this.#unsupported(key);
  }
  async parts(key: string): Promise<{ part: number; etag: string; size: number }[]> {
    this.#unsupported(key);
  }

  async delete(key: string): Promise<void> {
    await this.store.delete(this.prefix + key);
  }
}
