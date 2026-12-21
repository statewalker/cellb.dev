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

export interface ObjectStore {
  get(key: string): Promise<StoredObject | undefined>;
  /** Returns the new etag; throws PreconditionFailedError when a condition fails. */
  put(
    key: string,
    body: Uint8Array,
    cond?: PutConditions,
    attrs?: ObjectAttributes,
  ): Promise<string>;
  /** Keys under a prefix, ascending. */
  list(prefix: string): Promise<string[]>;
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
  const isFile = async (p: string) => (await kind(p)) === "file";
  /** The names `key` may be kept at: its own (if a path) first, then its escaped one. */
  const names = (key: string) => (pathlike(key) ? [key, escapedName(key)] : [escapedName(key)]);
  /** The name `key` is kept at now, if it is stored. */
  const located = async (key: string) => {
    for (const name of names(key)) if (await isFile(path(name))) return name;
    return undefined;
  };
  const isEmptyDirectory = async (p: string) => {
    if ((await kind(p)) !== "directory") return false;
    for await (const _ of files.list(p)) return false;
    return true;
  };
  /** The name a write of `key` uses: its own, unless the tree keeps that from being a file. */
  const target = async (key: string) => {
    if (!plain(key)) return escapedName(key);
    const segments = key.split("/");
    for (let i = 1; i < segments.length; i++)
      if (await isFile(path(segments.slice(0, i).join("/")))) return escapedName(key);
    for (const p of [path(key), etagPath(key)]) {
      // A directory its keys' deletes left empty is no longer in the way.
      if (await isEmptyDirectory(p)) await files.remove(p);
      if ((await kind(p)) === "directory") return escapedName(key);
    }
    return key;
  };
  /** Removes the files of `key` kept at `name` (never a directory of other keys). */
  const removeAt = async (name: string) => {
    for (const p of [path(name), etagPath(name), attrsPath(name)])
      if (await isFile(p)) await files.remove(p);
  };
  let lock: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const r = lock.then(fn, fn);
    lock = r.catch(() => {});
    return r;
  };
  const get = async (key: string): Promise<StoredObject | undefined> => {
    const name = await located(key);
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
    get,
    put(key, body, cond, attrs) {
      return serial(async () => {
        checkConditions(key, await get(key), cond);
        const etag = `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
        const name = await target(key);
        await files.write(path(name), [body]);
        await files.write(etagPath(name), [utf8.encode(etag)]);
        await files.write(attrsPath(name), [
          utf8.encode(JSON.stringify({ attrs, modifiedMs: Date.now() })),
        ]);
        for (const other of names(key)) if (other !== name) await removeAt(other);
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
