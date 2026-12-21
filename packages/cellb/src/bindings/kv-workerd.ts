/**
 * The KV binding as `workerd serve` answers it: workerd's binding (src/workerd/api/kv.c++) in
 * front of workerd's own KV service (src/workerd/server/kv/kv.js), whose refusals reach the
 * Worker as `KV <METHOD> failed: <status> <statusText>`. What is stored, and how, stays celld's
 * (`vendor/celld/kv.js`, its namespace cell and blobs): this class only checks, words and shapes
 * as workerd does, then reads and writes through celld's client.
 */

/** The part of celld's KV client (`vendor/celld/kv.js` `KvNamespace`) this binding uses. */
export interface CelldKvClient {
  getWithMetadata(
    key: string | string[],
    type: "arrayBuffer",
  ): Promise<
    | { value: ArrayBuffer | null; metadata: unknown }
    | Map<string, { value: ArrayBuffer | null; metadata: unknown }>
  >;
  put(
    key: string,
    value: Uint8Array,
    options: { metadata?: unknown; expiration?: number },
  ): Promise<void>;
  delete(key: string): Promise<void>;
  deleteBulk?(keys: unknown): Promise<void>;
  list(options: { prefix?: string; limit?: number; cursor?: string }): Promise<{
    keys: { name: string; metadata?: unknown; expiration?: number }[];
    list_complete: boolean;
    cursor?: string;
  }>;
}

// kv.js's limits (workerd serve's KV service).
const MAX_VALUE = 25 * 1024 * 1024;
const MAX_METADATA = 1024;
const MAX_KEY = 512;
const MAX_BULK_BYTES = 25 * 1024 * 1024;
const MAX_LIST = 1000;
const MAX_BULK = 100;
const MIN_EXPIRATION_TTL = 60;
const MIN_CACHE_TTL = 30;

const encoder = new TextEncoder();
const bytesOf = (s: string) => encoder.encode(s).byteLength;
// kj's readAllText keeps a leading BOM; TextDecoder drops it unless told not to.
const text = (b: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(b);
const utf8 = (b: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(b);

/** `KV <method> failed: <status> <statusText>`: a refusal of workerd's KV service. */
const failed = (method: string, status: number, statusText: string) =>
  new Error(`KV ${method} failed: ${status} ${statusText}`);

/** jsg's `int`: ToNumber, a non-finite number is 0, truncated, refused outside int32. */
export function jsgInt(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const t = Math.trunc(n);
  if (t > 2147483647 || t < -2147483648)
    throw new TypeError(
      "Value out of range. Must be between -2147483648 and 2147483647 (inclusive).",
    );
  return t;
}

/** kv.c++'s validateKeyName. */
function validateKeyName(method: string, name: string) {
  if (name === "") throw new TypeError("Key name cannot be empty.");
  if (name === ".") throw new TypeError('"." is not allowed as a key name.');
  if (name === "..") throw new TypeError('".." is not allowed as a key name.');
  const n = bytesOf(name);
  if (n > MAX_KEY)
    throw failed(
      method,
      414,
      `UTF-8 encoded length of ${n} exceeds key length limit of ${MAX_KEY}.`,
    );
}

/** kv.js's validateLength (a list prefix, a bulk key). */
function validateLength(method: string, key: string) {
  const n = bytesOf(key);
  if (n > MAX_KEY)
    throw failed(
      method,
      414,
      `UTF-8 encoded length of ${n} exceeds key length limit of ${MAX_KEY}.`,
    );
}

/** kv.js's cacheTtl: the `cache_ttl` parameter (absent: the default). */
function checkCacheTtl(method: string, value: string | undefined) {
  if (value === undefined) return;
  const ttl = Number(value);
  if (!Number.isInteger(ttl) || ttl < MIN_CACHE_TTL)
    throw failed(
      method,
      400,
      `Invalid cache_ttl of ${value}. Cache TTL must be at least ${MIN_CACHE_TTL}.`,
    );
}

/** A GetOptions or type string, as the binding reads it. */
function readOptions(options: unknown): { type?: string; cacheTtl?: string } {
  if (options === undefined || options === null) return {};
  if (typeof options !== "object") return { type: String(options) };
  const o = options as { type?: unknown; cacheTtl?: unknown };
  return {
    ...(o.type !== undefined ? { type: String(o.type) } : {}),
    ...(o.cacheTtl !== undefined ? { cacheTtl: String(jsgInt(o.cacheTtl)) } : {}),
  };
}

/** A canonical array index, which the binding's bulk Map skips (`IndexFilter::SKIP_INDICES`). */
const isIndex = (k: string) => /^(0|[1-9]\d*)$/.test(k) && Number(k) < 4294967295;

const PUT_TYPES =
  "KV put() accepts only strings, ArrayBuffers, ArrayBufferViews, and ReadableStreams as values.";

/** A put body's bytes, or `size` past the limit (the stream drained, nothing kept past it). */
async function putBytes(value: unknown): Promise<{ bytes?: Uint8Array; size: number }> {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    const bytes = encoder.encode(String(value));
    return { bytes, size: bytes.byteLength };
  }
  if (value instanceof ArrayBuffer) {
    const bytes = new Uint8Array(value.slice(0));
    return { bytes, size: bytes.byteLength };
  }
  if (ArrayBuffer.isView(value)) {
    const bytes = new Uint8Array(value.byteLength);
    bytes.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    return { bytes, size: bytes.byteLength };
  }
  if (typeof ReadableStream !== "undefined" && value instanceof ReadableStream) {
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = value.getReader();
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      const c = ArrayBuffer.isView(chunk)
        ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : chunk instanceof ArrayBuffer
          ? new Uint8Array(chunk)
          : encoder.encode(String(chunk));
      size += c.byteLength;
      if (size <= MAX_VALUE) chunks.push(c.slice());
    }
    if (size > MAX_VALUE) return { size };
    const bytes = new Uint8Array(size);
    let o = 0;
    for (const c of chunks) {
      bytes.set(c, o);
      o += c.byteLength;
    }
    return { bytes, size };
  }
  throw new TypeError(PUT_TYPES);
}

/** kv.js's expires: the absolute expiration in seconds, or undefined. */
function expires(expiration?: number, expirationTtl?: number): number | undefined {
  const now = Math.floor(Date.now() / 1000);
  if (expirationTtl !== undefined) {
    const bad = `Invalid expiration_ttl of ${expirationTtl}.`;
    if (expirationTtl <= 0)
      throw failed("PUT", 400, `${bad} Please specify integer greater than 0.`);
    if (expirationTtl < MIN_EXPIRATION_TTL)
      throw failed("PUT", 400, `${bad} Expiration TTL must be at least ${MIN_EXPIRATION_TTL}.`);
    return now + expirationTtl;
  }
  if (expiration === undefined) return undefined;
  const bad = `Invalid expiration of ${expiration}.`;
  if (expiration <= now)
    throw failed(
      "PUT",
      400,
      `${bad} Please specify integer greater than the current number of seconds since the UNIX epoch.`,
    );
  if (expiration < now + MIN_EXPIRATION_TTL)
    throw failed(
      "PUT",
      400,
      `${bad} Expiration times must be at least ${MIN_EXPIRATION_TTL} seconds in the future.`,
    );
  return expiration;
}

/** A list cursor of workerd's (base64 of the last key's UTF-8) as celld's (hex). */
function celldCursor(cursor: string): string {
  let key: string;
  try {
    key = utf8(Uint8Array.from(atob(cursor), (c) => c.charCodeAt(0)));
  } catch {
    throw failed("GET", 400, "Invalid cursor.");
  }
  return [...encoder.encode(key)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const workerdCursor = (key: string) => btoa(String.fromCharCode(...encoder.encode(key)));

/** A single get's value as the binding converts a response body. */
function convert(bytes: Uint8Array, type: string): unknown {
  switch (type) {
    case "stream":
      return new Response(bytes as Uint8Array<ArrayBuffer>).body;
    case "text":
      return text(bytes);
    case "arrayBuffer":
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    case "json":
      return JSON.parse(text(bytes));
    default:
      throw new TypeError(
        'Unknown response type. Possible types are "text", "arrayBuffer", "json", and "stream".',
      );
  }
}

/** The KV namespace binding, as workerd serve's. */
export class WorkerdKvNamespace {
  readonly #celld: CelldKvClient;

  constructor(celld: CelldKvClient) {
    this.#celld = celld;
  }

  async get(name: unknown, options?: unknown): Promise<unknown> {
    if (Array.isArray(name)) return this.#bulk(name, options, false);
    const r = await this.#single(name, options);
    return r.value;
  }

  async getWithMetadata(name: unknown, options?: unknown): Promise<unknown> {
    if (Array.isArray(name)) return this.#bulk(name, options, true);
    return this.#single(name, options);
  }

  async #single(name: unknown, options: unknown) {
    const key = String(name);
    const { type, cacheTtl } = readOptions(options);
    validateKeyName("GET", key);
    checkCacheTtl("GET", cacheTtl);
    // workerd serve's KV keeps no cache locally: every single read is a miss.
    const cacheStatus = "MISS";
    const row = (await this.#celld.getWithMetadata(key, "arrayBuffer")) as {
      value: ArrayBuffer | null;
      metadata: unknown;
    };
    if (row.value === null) return { value: null, metadata: null, cacheStatus };
    const value = convert(new Uint8Array(row.value), type ?? "text");
    return { value, metadata: row.metadata ?? null, cacheStatus };
  }

  async #bulk(names: unknown[], options: unknown, withMetadata: boolean) {
    const keys = names.map(String);
    const { type: asked, cacheTtl } = readOptions(options);
    // The binding sends no type when it is empty.
    const type = asked === undefined || asked === "" ? "text" : asked;
    if (type !== "text" && type !== "json")
      throw failed("GET_BULK", 400, `"${type}" is not a valid type. Use "json" or "text"`);
    if (keys.length > MAX_BULK)
      throw failed("GET_BULK", 400, `You can request a maximum of ${MAX_BULK} keys`);
    if (keys.length < 1) throw failed("GET_BULK", 400, "You must request a minimum of 1 key");
    for (const key of keys) {
      if (key === "") throw failed("GET_BULK", 400, "Key names must not be empty");
      if (key === "." || key === "..")
        throw failed("GET_BULK", 400, `Illegal key name "${key}". Please use a different name.`);
      validateLength("GET_BULK", key);
    }
    checkCacheTtl("GET_BULK", cacheTtl);
    const rows = (await this.#celld.getWithMetadata([...new Set(keys)], "arrayBuffer")) as Map<
      string,
      { value: ArrayBuffer | null; metadata: unknown }
    >;
    // kv.js builds a plain object (so `__proto__` is lost) and answers it as JSON; the binding
    // makes a Map of its own non-index keys.
    const out: Record<string, unknown> = {};
    let total = 0;
    for (const key of keys) {
      const row = rows.get(key);
      if (!row || row.value === null) {
        out[key] = null;
        continue;
      }
      const bytes = new Uint8Array(row.value);
      total += bytes.byteLength;
      if (total > MAX_BULK_BYTES)
        throw failed(
          "GET_BULK",
          413,
          `Total size of request exceeds the limit of ${MAX_BULK_BYTES / 1024 / 1024}MB`,
        );
      let value: unknown = new TextDecoder().decode(bytes);
      if (type === "json") {
        try {
          value = JSON.parse(utf8(bytes));
        } catch {
          throw failed(
            "GET_BULK",
            400,
            "At least one of the requested keys corresponds to a non-json value",
          );
        }
      }
      out[key] = withMetadata ? { value, metadata: row.metadata ?? null } : value;
    }
    const answered = JSON.parse(JSON.stringify(out)) as Record<string, unknown>;
    return new Map(Object.keys(answered).flatMap((k) => (isIndex(k) ? [] : [[k, answered[k]]])));
  }

  async put(name: unknown, value: unknown, options?: unknown): Promise<void> {
    const key = String(name);
    validateKeyName("PUT", key);
    const o = (options ?? {}) as {
      expiration?: unknown;
      expirationTtl?: unknown;
      metadata?: unknown;
    };
    const expiration = o.expiration !== undefined ? jsgInt(o.expiration) : undefined;
    const expirationTtl = o.expirationTtl !== undefined ? jsgInt(o.expirationTtl) : undefined;
    const metadataJson =
      o.metadata === undefined || o.metadata === null ? undefined : JSON.stringify(o.metadata);
    const body = await putBytes(value);
    if (body.size > MAX_VALUE)
      throw failed("PUT", 413, `Value length of ${body.size} exceeds limit of ${MAX_VALUE}.`);
    const at = expires(expiration, expirationTtl);
    if (metadataJson !== undefined && bytesOf(metadataJson) > MAX_METADATA)
      throw failed(
        "PUT",
        413,
        `Metadata length of ${bytesOf(metadataJson)} exceeds limit of ${MAX_METADATA}.`,
      );
    await this.#celld.put(key, body.bytes as Uint8Array, {
      ...(metadataJson !== undefined ? { metadata: JSON.parse(metadataJson) } : {}),
      ...(at !== undefined ? { expiration: at } : {}),
    });
  }

  async delete(name: unknown): Promise<void> {
    const key = String(name);
    validateKeyName("DELETE", key);
    await this.#celld.delete(key);
  }

  /** Not served by workerd serve's KV (no `delete` RPC method there): celld's. */
  async deleteBulk(keys: unknown): Promise<void> {
    await this.#celld.deleteBulk?.(keys);
  }

  async list(options?: unknown): Promise<unknown> {
    const o = (options ?? {}) as { limit?: unknown; prefix?: unknown; cursor?: unknown };
    const asked = o.limit !== undefined ? jsgInt(o.limit) : 0;
    const prefix = o.prefix === undefined || o.prefix === null ? "" : String(o.prefix);
    const cursor = o.cursor === undefined || o.cursor === null ? "" : String(o.cursor);
    // The binding sends key_count_limit only above 0.
    const limit = asked > 0 ? asked : MAX_LIST;
    if (limit > MAX_LIST)
      throw failed(
        "GET",
        400,
        `Invalid key_count_limit of ${limit}. Please specify an integer less than ${MAX_LIST}.`,
      );
    const after = cursor ? celldCursor(cursor) : undefined;
    validateLength("GET", prefix);
    const page = await this.#celld.list({
      ...(prefix ? { prefix } : {}),
      limit,
      ...(after !== undefined ? { cursor: after } : {}),
    });
    const keys = page.keys.map((k) => {
      const key: Record<string, unknown> = { name: k.name };
      if (k.expiration !== undefined) key.expiration = k.expiration;
      if (k.metadata !== undefined) key.metadata = k.metadata;
      return key;
    });
    const result: Record<string, unknown> = { keys, list_complete: page.list_complete };
    if (!page.list_complete) result.cursor = workerdCursor(page.keys[page.keys.length - 1].name);
    result.cacheStatus = null;
    return result;
  }
}
