/**
 * The KV namespace binding as workerd's (src/workerd/api/kv.c++): the HTTP requests it makes to
 * its service (`GET`/`PUT`/`DELETE /<key>?urlencoded=true`, `GET /?prefix=…` for a page of keys,
 * `POST /bulk/get`), with only the checks the binding itself makes; the service, workerd serve's
 * own (`vendor/workerd-services/kv.js`), does the rest and stores the values. A refusal of the
 * service reaches the Worker as `KV <METHOD> failed: <status> <statusText>`. A value's metadata
 * travels as the UTF-8 of its JSON in `CF-KV-Metadata`, as the C++ binding writes and reads it
 * (workerd-headers.ts), so it may hold any text.
 */

import { resourceType } from "../core/resource-type.js";
import { utf8Bytes, utf8Text } from "./workerd-headers.js";

/** A service the binding sends its requests to (workerd's subrequest channel). */
export interface KvFetcher {
  fetch(request: Request): Promise<Response>;
}

// As documented in Cloudflare's Worker KV limits (kv.c++'s kMaxKeyLength).
const MAX_KEY = 512;

const encoder = new TextEncoder();
const bytesOf = (s: string) => encoder.encode(s).byteLength;
// kj's readAllText keeps a leading BOM; TextDecoder drops it unless told not to.
const text = (b: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(b);

/** The reason phrase workerd's HTTP stack gives a status a response sets none for. */
const REASONS: Record<number, string> = {
  400: "Bad Request",
  404: "Not Found",
  405: "Method Not Allowed",
  413: "Payload Too Large",
  414: "URI Too Long",
  429: "Too Many Requests",
  500: "Internal Server Error",
};
export const statusTextOf = (r: Response) => utf8Text(r.statusText) || REASONS[r.status] || "";

/** kv.c++'s checkForErrorStatus. */
function check(method: string, r: Response) {
  if (r.status < 200 || r.status >= 300)
    throw new Error(`KV ${method} failed: ${r.status} ${statusTextOf(r)}`);
}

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
    throw new Error(
      `KV ${method} failed: 414 UTF-8 encoded length of ${n} exceeds key length limit of ${MAX_KEY}.`,
    );
}

/** A GetOptions or type string, as the binding reads it. */
function readOptions(options: unknown): { type?: string; cacheTtl?: number } {
  if (options === undefined || options === null) return {};
  if (typeof options !== "object") return { type: String(options) };
  const o = options as { type?: unknown; cacheTtl?: unknown };
  return {
    ...(o.type !== undefined ? { type: String(o.type) } : {}),
    ...(o.cacheTtl !== undefined ? { cacheTtl: jsgInt(o.cacheTtl) } : {}),
  };
}

const PUT_TYPES =
  "KV put() accepts only strings, ArrayBuffers, ArrayBufferViews, and ReadableStreams as values.";

/** A put body as the binding sends it: text, bytes or the stream itself. */
function putBody(value: unknown): BodyInit {
  if (value === null || (typeof value !== "object" && typeof value !== "function"))
    return String(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    const bytes = new Uint8Array(value.byteLength);
    bytes.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    return bytes;
  }
  if (typeof ReadableStream !== "undefined" && value instanceof ReadableStream) return value;
  throw new TypeError(PUT_TYPES);
}

const URL_BASE = "https://fake-host/";
const keyUrl = (key: string) => `${URL_BASE}${encodeURIComponent(key)}?urlencoded=true`;

/**
 * A put as the binding sends it, but taking any `expiration` (seconds) the service takes: the
 * binding reads it as jsg's `int`, which ends in 2038, while the service, like the KV CellB kept
 * before, stores any. What the move of an older CellB's entries writes through (celld-migration.ts).
 */
export async function putThroughService(
  service: KvFetcher,
  key: string,
  value: ArrayBuffer | Uint8Array,
  options: { expiration?: number; metadata?: unknown } = {},
): Promise<void> {
  validateKeyName("PUT", key);
  let url = keyUrl(key);
  if (options.expiration !== undefined) url += `&expiration=${Math.trunc(options.expiration)}`;
  const headers = new Headers();
  if (options.metadata !== undefined && options.metadata !== null)
    headers.set("CF-KV-Metadata", utf8Bytes(JSON.stringify(options.metadata)));
  const r = await service.fetch(new Request(url, { method: "PUT", headers, body: putBody(value) }));
  check("PUT", r);
  await r.arrayBuffer();
}

/** The KV namespace binding, as workerd's. */
export class WorkerdKvNamespace {
  readonly #service: () => KvFetcher;

  constructor(service: () => KvFetcher) {
    this.#service = service;
  }

  #fetch(url: string, init?: RequestInit): Promise<Response> {
    const body = init?.body;
    const streamed = typeof ReadableStream !== "undefined" && body instanceof ReadableStream;
    return this.#service().fetch(
      new Request(url, streamed ? ({ ...init, duplex: "half" } as RequestInit) : init),
    );
  }

  async get(name: unknown, options?: unknown): Promise<unknown> {
    if (Array.isArray(name)) return this.#bulk(name, options, false);
    return (await this.#single(name, options)).value;
  }

  async getWithMetadata(name: unknown, options?: unknown): Promise<unknown> {
    if (Array.isArray(name)) return this.#bulk(name, options, true);
    return this.#single(name, options);
  }

  async #single(name: unknown, options: unknown) {
    const key = String(name);
    validateKeyName("GET", key);
    const { type, cacheTtl } = readOptions(options);
    const url = keyUrl(key) + (cacheTtl !== undefined ? `&cache_ttl=${cacheTtl}` : "");
    const r = await this.#fetch(url);
    const cacheStatus = r.headers.get("CF-Cache-Status");
    if (r.status === 404 || r.status === 410) {
      await r.body?.cancel();
      return { value: null, metadata: null, cacheStatus };
    }
    check("GET", r);
    const meta = r.headers.get("CF-KV-Metadata");
    let value: unknown;
    switch (type ?? "text") {
      case "stream":
        value = r.body;
        break;
      case "text":
        value = text(new Uint8Array(await r.arrayBuffer()));
        break;
      case "arrayBuffer":
        value = await r.arrayBuffer();
        break;
      case "json":
        value = JSON.parse(text(new Uint8Array(await r.arrayBuffer())));
        break;
      default:
        await r.body?.cancel();
        throw new TypeError(
          'Unknown response type. Possible types are "text", "arrayBuffer", "json", and "stream".',
        );
    }
    return { value, metadata: meta === null ? null : JSON.parse(utf8Text(meta)), cacheStatus };
  }

  async #bulk(names: unknown[], options: unknown, withMetadata: boolean) {
    // kv.c++'s formBulkBodyString.
    const { type, cacheTtl } = readOptions(options);
    const body: Record<string, unknown> = { keys: names.map(String) };
    if (type !== undefined && type !== "") body.type = type;
    if (withMetadata) body.withMetadata = true;
    if (cacheTtl !== undefined) body.cacheTtl = String(cacheTtl);
    const r = await this.#fetch(`${URL_BASE}bulk/get`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    check("GET_BULK", r);
    const result = JSON.parse(await r.text()) as unknown;
    // A Map of the answer's own keys, array indices skipped (IndexFilter::SKIP_INDICES).
    const map = new Map<string, unknown>();
    if (typeof result === "object" && result !== null)
      for (const k of Object.keys(result))
        if (!isIndex(k)) map.set(k, (result as Record<string, unknown>)[k]);
    return map;
  }

  async put(name: unknown, value: unknown, options?: unknown): Promise<void> {
    const key = String(name);
    validateKeyName("PUT", key);
    let url = keyUrl(key);
    const headers = new Headers();
    if (options !== undefined && options !== null) {
      const o = options as { expiration?: unknown; expirationTtl?: unknown; metadata?: unknown };
      if (o.expiration !== undefined) url += `&expiration=${jsgInt(o.expiration)}`;
      if (o.expirationTtl !== undefined) url += `&expiration_ttl=${jsgInt(o.expirationTtl)}`;
      if (o.metadata !== undefined && o.metadata !== null)
        headers.set("CF-KV-Metadata", utf8Bytes(JSON.stringify(o.metadata) ?? "undefined"));
    }
    const body = putBody(value);
    if (typeof body === "string") headers.set("content-type", "text/plain;charset=UTF-8");
    const r = await this.#fetch(url, { method: "PUT", headers, body });
    check("PUT", r);
    await r.arrayBuffer();
  }

  async delete(name: unknown): Promise<void> {
    const key = String(name);
    validateKeyName("DELETE", key);
    const r = await this.#fetch(keyUrl(key), { method: "DELETE" });
    check("DELETE", r);
    await r.body?.cancel();
  }

  /** kv.c++'s deleteBulk: the service's RPC method `delete`, which workerd serve's has none of. */
  async deleteBulk(_keys: unknown): Promise<void> {
    throw new TypeError('The RPC receiver does not implement the method "delete".');
  }

  async list(options?: unknown): Promise<unknown> {
    const query = new URLSearchParams();
    if (options !== undefined && options !== null) {
      const o = options as { limit?: unknown; prefix?: unknown; cursor?: unknown };
      if (o.limit !== undefined) {
        const limit = jsgInt(o.limit);
        if (limit > 0) query.append("key_count_limit", String(limit));
      }
      if (o.prefix !== undefined && o.prefix !== null) query.append("prefix", String(o.prefix));
      if (o.cursor !== undefined && o.cursor !== null) query.append("cursor", String(o.cursor));
    }
    const q = query.toString();
    const r = await this.#fetch(`${URL_BASE}${q ? `?${q}` : ""}`);
    check("GET", r);
    const cacheStatus = r.headers.get("CF-Cache-Status");
    const result = JSON.parse(await r.text()) as Record<string, unknown>;
    // kv.c++'s parseListMetadata: each key's metadata parsed, and the cache status.
    if (Array.isArray(result.keys))
      for (const k of result.keys as Record<string, unknown>[])
        if (typeof k?.metadata === "string") k.metadata = JSON.parse(k.metadata);
    result.cacheStatus = cacheStatus;
    return result;
  }
}
// Worker code reads it as workerd's `KvNamespace` (api/kv.h): `[object KvNamespace]`.
resourceType(WorkerdKvNamespace, "KvNamespace");

/** A canonical array index, which the binding's bulk Map skips (`IndexFilter::SKIP_INDICES`). */
const isIndex = (k: string) => /^(0|[1-9]\d*)$/.test(k) && Number(k) < 4294967295;
