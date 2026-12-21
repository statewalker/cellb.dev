/**
 * The bucket celld needs (docs/guarantees.md): conditional create, conditional overwrite,
 * read-after-write, ranged reads, listing. One interface, several stores: memory, a webrun
 * FilesApi (OPFS in browsers), celld dev's local `objects.sqlite3` (Node), and S3-compatible
 * HTTP (SigV4 over fetch — works from a browser when the bucket allows CORS).
 */
export interface StoredObject {
  body: Uint8Array;
  etag: string;
  /** Content headers and user metadata, as the bucket keeps them beside the bytes. */
  attrs?: ObjectAttributes;
  /** Last modification, ms since the epoch (R2's `uploaded`). */
  modifiedMs?: number;
}

/**
 * What a bucket stores beside an object's bytes (celld's BlobAttributes): the five content
 * headers, and flat user metadata (S3 `x-amz-meta-*`). celld's R2 record lives in the
 * user-metadata entry `celld-r2`.
 */
export interface ObjectAttributes {
  contentType?: string;
  contentLanguage?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  cacheControl?: string;
  metadata?: Record<string, string>;
}

export interface PutConditions {
  /** "*": create only (fail if the key exists). */
  ifNoneMatch?: "*";
  /** Overwrite only if the current object has this etag. */
  ifMatch?: string;
}

/**
 * A store's refusal of a call, with the status and code it answered (S3's `<Code>`:
 * `NoSuchUpload`, `InvalidPart`, `EntityTooSmall`…), which a `bucket` service answers as is.
 */
export class ObjectStoreRefusal extends Error {
  readonly status: number;
  readonly code: string;
  // No parameter properties: the sources also run under Node's type stripping (test/p40).
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ObjectStoreRefusal";
    this.status = status;
    this.code = code;
  }
}

/**
 * S3's multipart uploads, on a store that makes them (an S3-compatible bucket): what a workerd
 * cluster's `bucket` service asks of the cluster's bucket for R2's multipart uploads and for a
 * write over 8 MiB (cluster/client.rs `S3Multipart`). A refusal is an `ObjectStoreRefusal`.
 */
export interface MultipartUploads {
  /** Starts an upload of `key`, whose object gets `attrs`: its ID. */
  begin(key: string, attrs?: ObjectAttributes): Promise<string>;
  /** Uploads part `n` (1 to 10,000) of `upload`, replacing any before: its ETag, unquoted. */
  part(key: string, upload: string, n: number, body: Uint8Array): Promise<string>;
  /** Writes the object of `upload` from `parts` (numbers ascending, ETags): its ETag. */
  complete(key: string, upload: string, parts: [number, string][]): Promise<string>;
  /** Drops `upload` and its parts. */
  abort(key: string, upload: string): Promise<void>;
  /** The parts of `upload` so far, ascending: number, ETag unquoted, size. */
  parts(key: string, upload: string): Promise<{ part: number; etag: string; size: number }[]>;
}

export interface ObjectStore {
  /** S3's multipart uploads, where the store makes them. */
  readonly uploads?: MultipartUploads;
  get(key: string): Promise<StoredObject | undefined>;
  /** Returns the new etag; throws PreconditionFailedError when a condition fails. */
  put(
    key: string,
    body: Uint8Array,
    cond?: PutConditions,
    attrs?: ObjectAttributes,
  ): Promise<string>;
  /**
   * Keys under a prefix, ascending. With `limit`, a store may stop once it has that many (the
   * first ones): an S3 bucket's listing is paged, and asking whether a prefix holds anything
   * needs one key.
   */
  list(prefix: string, opts?: { limit?: number }): Promise<string[]>;
  delete(key: string): Promise<void>;
}

export class PreconditionFailedError extends Error {
  constructor(key: string) {
    super(`precondition failed for ${key}`);
    this.name = "PreconditionFailedError";
  }
}

const checkConditions = (key: string, cur: StoredObject | undefined, cond?: PutConditions) => {
  if (cond?.ifNoneMatch === "*" && cur) throw new PreconditionFailedError(key);
  if (cond?.ifMatch !== undefined && cur?.etag !== cond.ifMatch)
    throw new PreconditionFailedError(key);
};

/** An object store in memory, for tests and single-process runs. */
export function memoryObjectStore(): ObjectStore {
  const objects = new Map<string, StoredObject>();
  let n = 0;
  return {
    async get(key) {
      return objects.get(key);
    },
    async put(key, body, cond, attrs) {
      checkConditions(key, objects.get(key), cond);
      const etag = String(++n);
      objects.set(key, {
        body: body.slice(),
        etag,
        attrs: attrs ? structuredClone(attrs) : undefined,
        modifiedMs: Date.now(),
      });
      return etag;
    },
    async list(prefix) {
      return [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

/** Where `filesApiObjectStore` keeps a key that cannot be a file of its own name. */
const ESCAPED = ".cellb-keys";
/** The longest segment kept as a file name (most filesystems allow 255 bytes). */
const MAX_SEGMENT = 200;
const utf8 = new TextEncoder();

const toHex = (key: string) =>
  Array.from(utf8.encode(key), (b) => b.toString(16).padStart(2, "0")).join("");

function fromHex(hex: string): string | undefined {
  if (!/^(?:[0-9a-f]{2})*$/.test(hex)) return undefined;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(out);
  } catch {
    return undefined;
  }
}

/**
 * The escaped name of `key`: `.cellb-keys/` and its UTF-8 bytes in hex, cut into directories of
 * {@link MAX_SEGMENT} digits and ended by `~` (never a digit: no escaped name is the directory of
 * another).
 */
function escapedName(key: string): string {
  const hex = toHex(key);
  const parts: string[] = [];
  for (let i = 0; i + MAX_SEGMENT < hex.length; i += MAX_SEGMENT)
    parts.push(hex.slice(i, i + MAX_SEGMENT));
  parts.push(`${hex.slice(parts.length * MAX_SEGMENT)}~`);
  return `${ESCAPED}/${parts.join("/")}`;
}

/** The key an escaped name (below `.cellb-keys/`) stands for. */
function unescapedKey(rest: string): string | undefined {
  if (!rest.endsWith("~")) return undefined;
  return fromHex(rest.slice(0, -1).split("/").join(""));
}

/** Segments a path cannot hold: empty ones (the root, a `//`), `.` and `..`. */
const pathlike = (key: string) => !key.split("/").some((s) => s === "" || s === "." || s === "..");

/**
 * Whether `key` may be the file of its own name: a path (see {@link pathlike}) whose segments fit
 * a file name and whose first segment is none of the store's own directories.
 */
function plain(key: string): boolean {
  if (!pathlike(key)) return false;
  const segments = key.split("/");
  if ([".etags", ".attrs", ESCAPED].includes(segments[0])) return false;
  return segments.every((s) => utf8.encode(s).byteLength <= MAX_SEGMENT);
}

/**
 * A FilesApi as a bucket (OPFS, node fs, …): celld's file layout, a file per key under `root`
 * (`<root>/<key>`), its etag in `<root>/.etags/<key>`, its attributes and time in
 * `<root>/.attrs/<key>.json`. A key that cannot be a file of its own name (an empty segment:
 * R2's empty key, `a//b`, `a/`; a `.` or `..` segment; a segment too long for a file name; a
 * key under one of the store's own directories; a key whose file a directory of other keys
 * holds, or below another key's file: `a` and `a/b`) is kept at {@link escapedName} instead
 * (statewalker/cellb.dev#509), so every key round-trips and `list` sees them all; every key
 * written before keeps its file.
 *
 * Conditions are checked then written — atomic only within one writer (a browser tab, or one
 * process): for several writers use a store with real conditional writes (S3, celld dev's
 * SQLite store).
 */
export function filesApiObjectStore(
  files: import("@statewalker/webrun-files").FilesApi,
  root = "/bucket",
): ObjectStore {
  const path = (name: string) => `${root}/${name}`;
  const etagPath = (name: string) => `${root}/.etags/${name}`;
  const attrsPath = (name: string) => `${root}/.attrs/${name}.json`;
  const read = async (p: string) => {
    if (!(await files.exists(p))) return undefined;
    const chunks: Uint8Array[] = [];
    for await (const c of files.read(p)) chunks.push(c);
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
    let o = 0;
    for (const c of chunks) {
      out.set(c, o);
      o += c.byteLength;
    }
    return out;
  };
  const kind = async (p: string) => (await files.stats(p))?.kind;
  /** The names `key` may be kept at: its own (if a path) first, then its escaped one. */
  const names = (key: string) => (pathlike(key) ? [key, escapedName(key)] : [escapedName(key)]);
  /**
   * Where `key` is kept now (`name`, undefined if it is not stored), and what its own name holds
   * (`own`: a stored key's file, a directory of other keys, or nothing).
   */
  const locate = async (key: string) => {
    const own = pathlike(key) ? await kind(path(key)) : undefined;
    if (own === "file") return { name: key, own };
    const escaped = escapedName(key);
    return { name: (await kind(path(escaped))) === "file" ? escaped : undefined, own };
  };
  /** The name a write of `key` uses: its own, unless the tree keeps that from being a file. */
  const target = async (key: string, own: string | undefined) => {
    if (own === "file") return key;
    if (!plain(key)) return escapedName(key);
    // The nearest existing ancestor must be a directory (then so are those above it).
    const segments = key.split("/");
    for (let i = segments.length - 1; i > 0; i--) {
      const up = await kind(path(segments.slice(0, i).join("/")));
      if (up === "file") return escapedName(key);
      if (up === "directory") break;
    }
    if (own === "directory") {
      // A directory its keys' deletes left empty is no longer in the way.
      for await (const _ of files.list(path(key))) return escapedName(key);
      await files.remove(path(key));
      if ((await kind(etagPath(key))) === "directory") await files.remove(etagPath(key));
    }
    return key;
  };
  /** Removes the files of `key` kept at `name` (never a directory of other keys). */
  const removeAt = async (name: string) => {
    if ((await kind(path(name))) !== "file") return;
    await files.remove(path(name));
    await files.remove(etagPath(name));
    await files.remove(attrsPath(name));
  };
  let lock: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const r = lock.then(fn, fn);
    lock = r.catch(() => {});
    return r;
  };
  const getAt = async (name: string | undefined): Promise<StoredObject | undefined> => {
    if (name === undefined) return undefined;
    const body = await read(path(name));
    if (!body) return undefined;
    const side = await read(attrsPath(name));
    const extra = side
      ? (JSON.parse(new TextDecoder().decode(side)) as {
          attrs?: ObjectAttributes;
          modifiedMs?: number;
        })
      : {};
    return {
      body,
      etag: new TextDecoder().decode((await read(etagPath(name))) ?? new Uint8Array()),
      ...extra,
    };
  };
  return {
    async get(key) {
      return getAt((await locate(key)).name);
    },
    put(key, body, cond, attrs) {
      return serial(async () => {
        const at = await locate(key);
        checkConditions(key, await getAt(at.name), cond);
        const etag = `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
        const name = await target(key, at.own);
        await files.write(path(name), [body]);
        await files.write(etagPath(name), [utf8.encode(etag)]);
        await files.write(attrsPath(name), [
          utf8.encode(JSON.stringify({ attrs, modifiedMs: Date.now() })),
        ]);
        if (at.name !== undefined && at.name !== name) await removeAt(at.name);
        return etag;
      });
    },
    async list(prefix) {
      const out = new Set<string>();
      if (!(await files.exists(root))) return [];
      for await (const f of files.list(root, { recursive: true }))
        if (f.kind === "file") {
          const name = f.path.slice(root.length + 1);
          if (name.startsWith(".etags/") || name.startsWith(".attrs/")) continue;
          const key = name.startsWith(`${ESCAPED}/`)
            ? unescapedKey(name.slice(ESCAPED.length + 1))
            : name;
          if (key?.startsWith(prefix)) out.add(key);
        }
      return [...out].sort();
    },
    delete(key) {
      return serial(async () => {
        for (const name of names(key)) await removeAt(name);
      });
    },
  };
}
