/**
 * The Workers Cache API as `workerd serve` gives it (statewalker/cellb.dev#534): `caches.default`
 * and `caches.open(name)` keep what `put()` stores, and answer `match()` and `delete()`, through
 * workerd's cache service (cache-directory.ts). Each method checks, refuses and errs as workerd's
 * (api/cache.c++), in its order:
 *
 * - `put()` serializes the response as workerd sends it (its body compressed with gzip or Brotli
 *   when `Content-Encoding` is exactly `gzip` or `br`, unless `encodeBody: "manual"`), and reads
 *   its body at once: `bodyUsed` right after the call. Whether it is stored, and for how long, is
 *   the service's.
 * - `match()` gives workerd's response: its status and status text as stored, `CF-Cache-Status:
 *   HIT`, immutable headers (a clone's too), and a body decompressed as it is read. A range or a
 *   conditional request gets the service's 206, 304 or 416.
 * - `delete()` says whether a fresh entry was there.
 * - A key is the request's URL with its fragment, or its `cf.cacheKey`; a cache's name is its
 *   UTF-8, the default cache's none (`open("")` too).
 *
 * The Worker's `caches` are kept where its scope's cache binding says (worker-scope.ts), which
 * points at its runtime's cache service once its module was evaluated: before that, at global
 * scope, a match, put or delete is refused as workerd refuses I/O there. Code without a cache
 * service (a Worker Loader's) gets workerd's `No Cache was configured`.
 */

import { bodyLength, noteBodyLength, noteProxiedBody, WHOLE } from "../ws/body-length.js";
import {
  byteEntries,
  hostGet,
  hostReasonBytes,
  immutableHeaders,
  utf8Bytes,
} from "../ws/fetch-text.js";
import { CellsResponse } from "../ws/server.js";
import {
  encodesBodyManually,
  presentResponse,
  reasonPhrase,
  requestCf,
  WorkersResponse,
  withStatusText,
} from "../ws/workers-fetch.js";
import {
  type CacheAnswer,
  type CacheDirectory,
  entryName,
  stringBytes,
} from "./cache-directory.js";

/** The host's own classes, as this module sees them (it is external to user bundles). */
const HostRequest = globalThis.Request;
const HostResponse = globalThis.Response;
const HostHeaders = globalThis.Headers;

const DISALLOWED =
  "Disallowed operation called within global scope. Asynchronous I/O (ex: fetch() or connect()), setting a timeout, and generating random values are not allowed within global scope. To fix this error, perform this operation within a handler. https://developers.cloudflare.com/workers/runtime-apis/handlers/";
const ILLEGAL_INVOCATION =
  "Illegal invocation: function called with incorrect `this` reference. See https://developers.cloudflare.com/workers/observability/errors/#illegal-invocation-errors for details.";

/**
 * Where a Worker's caches are kept: not yet known (its module is being evaluated: global scope),
 * nowhere (null: no cache service), or a cache service. A plain object, so that every copy of
 * this module reads the same one: a shard thread runs a bundle of CellB while the Worker's code
 * imports CellB's own files, and each copy makes the `caches` of its own classes over it.
 */
export interface CacheBinding {
  service: CacheDirectory | null | undefined;
}

/** A CacheStorage's binding, and `Response`, the class of its matches (the Worker's own). */
interface Backend {
  binding: CacheBinding;
  Response: unknown;
}

const storages = new WeakMap<object, Backend>();
const cacheStates = new WeakMap<object, { backend: Backend; namespace: Uint8Array }>();

function backendOf(storage: unknown): Backend {
  const backend = typeof storage === "object" && storage !== null && storages.get(storage);
  if (!backend) throw new TypeError(ILLEGAL_INVOCATION);
  return backend;
}

function cacheOf(cache: unknown): { backend: Backend; namespace: Uint8Array } {
  const state = typeof cache === "object" && cache !== null && cacheStates.get(cache);
  if (!state) throw new TypeError(ILLEGAL_INVOCATION);
  return state;
}

const unimplemented = (method: string, on: string) =>
  new Error(`Failed to execute '${method}' on '${on}': the method is not implemented.`);

// =======================================================================================
// Arguments, as jsg converts them

/** A `Request or string` parameter: a Request as it is, anything else as its string. */
function requestArg(args: unknown[], method: string): Request | string {
  if (args.length === 0)
    throw new TypeError(
      `Failed to execute '${method}' on 'Cache': parameter 1 is not of type 'Request or string'.`,
    );
  const v = args[0];
  return v instanceof HostRequest ? v : `${v}`;
}

/** A `CacheQueryOptions` parameter: `ignoreMethod`, and none of the members workerd lacks. */
function optionsArg(args: unknown[], method: string): { ignoreMethod: boolean } {
  const v = args[1];
  if (v === undefined || v === null) return { ignoreMethod: false };
  if (typeof v !== "object" && typeof v !== "function")
    throw new TypeError(
      `Failed to execute '${method}' on 'Cache': parameter 2 is not of type 'CacheQueryOptions'.`,
    );
  const o = v as Record<string, unknown>;
  const ignoreMethod = !!o.ignoreMethod;
  for (const field of ["ignoreSearch", "ignoreVary", "cacheName"])
    if (o[field] !== undefined)
      throw new Error(`The '${field}' field on 'CacheQueryOptions' is not implemented.`);
  return { ignoreMethod };
}

/** A request as workerd's `Request::coerce` makes one of the argument. */
interface CacheRequest {
  url: string;
  method: string;
  headers?: Headers;
  cf?: unknown;
}

function coerce(input: Request | string): CacheRequest {
  if (input instanceof HostRequest)
    return { url: input.url, method: input.method, headers: input.headers, cf: requestCf(input) };
  let url: string;
  try {
    url = new URL(input).href;
  } catch {
    throw new TypeError(`Invalid URL: ${input}`);
  }
  return { url, method: "GET" };
}

/**
 * Whether the cache takes `url` as a key, as workerd's `validateUrl` asks kj's parser for an
 * HTTP proxy request: `<scheme>://`, an authority of host characters without user info, and no
 * fragment right after it (one in the path or query is part of it).
 */
export function validCacheUrl(url: string): boolean {
  const colon = url.indexOf(":");
  if (colon < 0 || !/^[A-Za-z][A-Za-z0-9+\-.]*$/.test(url.slice(0, colon))) return false;
  let rest = url.slice(colon + 1);
  if (!rest.startsWith("//")) return false;
  rest = rest.slice(2);
  const end = rest.search(/[/?#]/);
  const authority = end < 0 ? rest : rest.slice(0, end);
  if (!/^[A-Za-z0-9.\-:[\]_]*$/.test(authority)) return false;
  rest = end < 0 ? "" : rest.slice(end);
  // The path and the query take any '#'; what is left is a fragment after the authority.
  while (rest.startsWith("/")) {
    const next = rest.slice(1).search(/[/?]/);
    rest = next < 0 ? "" : rest.slice(next + 1);
  }
  if (rest.startsWith("?")) rest = "";
  return !rest.startsWith("#");
}

function checkedUrl(url: string): string {
  if (!validCacheUrl(url))
    throw new TypeError("Invalid URL. Cache API keys must be fully-qualified, valid URLs.");
  return url;
}

/** The entry of `request` in the cache `namespace`: its `cf.cacheKey`, else its URL. */
function entryOf(request: CacheRequest, namespace: Uint8Array): () => string {
  // The cf blob as workerd sends it (JSON), serialized before the cache is asked for.
  const cf = request.cf === undefined ? undefined : JSON.stringify(request.cf);
  return () => {
    const key = cf === undefined ? undefined : (JSON.parse(cf) as { cacheKey?: unknown })?.cacheKey;
    const bytes = typeof key === "string" && key !== "" ? utf8Bytes(key) : request.url;
    return entryName(namespace, stringBytes(bytes));
  };
}

/** The service, once workerd would have asked for its client. */
function serviceOf(backend: Backend): CacheDirectory {
  const service = backend.binding.service;
  if (!service) throw new Error("No Cache was configured");
  return service;
}

const strict = new TextDecoder("utf-8", { fatal: true });
/** A request header the service reads as text: its bytes as UTF-8, none if they are not. */
function textHeader(headers: Headers | undefined, name: string): string | undefined {
  const bytes = headers ? hostGet(headers, name) : null;
  if (bytes === null) return undefined;
  try {
    return strict.decode(stringBytes(bytes));
  } catch {
    return undefined;
  }
}

// =======================================================================================
// Bodies, as workerd's `Response::send` and `makeHttpResponse` encode and decode them

type Codec = { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
type NodeBuiltins = {
  zlib: {
    constants: Record<string, number>;
    createBrotliCompress(opts: object): unknown;
    createBrotliDecompress(): unknown;
  };
  toWeb(stream: unknown): Codec;
};

/** Node's zlib and its streams as web streams, where there is a Node. */
const nodeBuiltins = ((): NodeBuiltins | undefined => {
  const get = (globalThis as { process?: { getBuiltinModule?(id: string): unknown } }).process
    ?.getBuiltinModule;
  if (typeof get !== "function") return undefined;
  try {
    const zlib = get("node:zlib") as NodeBuiltins["zlib"] | undefined;
    const stream = get("node:stream") as { Duplex?: { toWeb(s: unknown): Codec } } | undefined;
    const Duplex = stream?.Duplex;
    return zlib && Duplex ? { zlib, toWeb: (s) => Duplex.toWeb(s) } : undefined;
  } catch {
    return undefined;
  }
})();

/** A web codec, if this host has one for `format`. */
function webCodec(
  Codec: typeof CompressionStream | typeof DecompressionStream | undefined,
  format: string,
): Codec | undefined {
  try {
    return Codec ? (new Codec(format as CompressionFormat) as Codec) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The compressor workerd sends a body through: gzip at zlib's default level, Brotli at kj's
 * (quality 5, a 2^19 window). None where the host has no Brotli (a browser): the body is kept as
 * it is.
 */
function compressor(encoding: "gzip" | "br"): Codec | undefined {
  if (encoding === "gzip") return new CompressionStream("gzip") as unknown as Codec;
  const node = nodeBuiltins;
  if (node) {
    const { BROTLI_PARAM_QUALITY, BROTLI_PARAM_LGWIN } = node.zlib.constants;
    return node.toWeb(
      node.zlib.createBrotliCompress({
        params: { [BROTLI_PARAM_QUALITY as number]: 5, [BROTLI_PARAM_LGWIN as number]: 19 },
      }),
    );
  }
  return webCodec(globalThis.CompressionStream, "brotli");
}

function decompressor(encoding: "gzip" | "br"): Codec | undefined {
  if (encoding === "gzip") return new DecompressionStream("gzip") as unknown as Codec;
  const node = nodeBuiltins;
  if (node) return node.toWeb(node.zlib.createBrotliDecompress());
  return webCodec(globalThis.DecompressionStream, "brotli");
}

/** The bytes of a chunk a body's stream gave. */
function bytesOf(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk))
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  throw new TypeError("This ReadableStream did not return bytes.");
}

async function* chunksOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) return;
      yield r.value;
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * `source` compressed as workerd compresses a body: nothing for a body without bytes (workerd
 * writes none), else the stream of the compressor. `cellb serve` sends answers through it too.
 */
export async function* encoded(
  source: AsyncIterator<Uint8Array>,
  encoding: "gzip" | "br",
): AsyncGenerator<Uint8Array> {
  let first: Uint8Array | undefined;
  while (first === undefined) {
    const r = await source.next();
    if (r.done) return;
    if (r.value.length) first = r.value;
  }
  const codec = compressor(encoding);
  const head = first;
  if (!codec) {
    yield head;
    for (let r = await source.next(); !r.done; r = await source.next()) yield r.value;
    return;
  }
  let started = false;
  const input = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (!started) {
        started = true;
        ctl.enqueue(head);
        return;
      }
      const r = await source.next();
      if (r.done) ctl.close();
      else ctl.enqueue(r.value);
    },
    async cancel() {
      await source.return?.(undefined);
    },
  });
  yield* chunksOf(input.pipeThrough(codec));
}

/** workerd's errors of a body that does not decompress. */
function decodeError(encoding: "gzip" | "br", e: unknown): TypeError {
  const name = encoding === "gzip" ? "Gzip" : "Brotli";
  const err = e as { code?: unknown; message?: unknown } | undefined;
  // Node's zlib ends a truncated stream with Z_BUF_ERROR, a browser says it was truncated.
  const premature =
    err?.code === "Z_BUF_ERROR" ||
    /truncated/i.test(typeof err?.message === "string" ? err.message : "");
  return new TypeError(
    premature ? `${name} compressed stream ended prematurely.` : `${name} decompression failed.`,
  );
}

/** `body` decompressed as it is read, as workerd reads a body with that `Content-Encoding`. */
function decoded(
  body: ReadableStream<Uint8Array>,
  encoding: "gzip" | "br",
): ReadableStream<Uint8Array> {
  const codec = decompressor(encoding);
  if (!codec) return body;
  const reader = body.pipeThrough(codec).getReader();
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      try {
        const r = await reader.read();
        if (r.done) ctl.close();
        else ctl.enqueue(r.value);
      } catch (e) {
        ctl.error(decodeError(encoding, e));
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

// =======================================================================================
// The methods

/** The response of a match, as workerd's `makeHttpResponse` makes it of the service's answer. */
function matched(answer: CacheAnswer, Self: unknown): Response {
  const headers = new HostHeaders();
  for (const [name, value] of answer.headers.entries) headers.append(name, value);
  let body: ReadableStream<Uint8Array> | null = answer.body;
  if ([101, 204, 205, 304].includes(answer.status)) {
    void body?.cancel().catch(() => {});
    body = null;
  }
  const encoding = hostGet(headers, "content-encoding");
  const decodes = body !== null && (encoding === "gzip" || encoding === "br");
  if (decodes) body = decoded(body as ReadableStream<Uint8Array>, encoding as "gzip" | "br");
  const out = new CellsResponse(body, {
    status: answer.status,
    statusText: hostReasonBytes(utf8Bytes(answer.text)),
    headers,
  });
  withStatusText(out, answer.text);
  // The service's body, which workerd's server writes once the handler is done (deferred
  // proxying), as a subrequest's; read as it was stored, it has the length the service gave it.
  noteProxiedBody(out.body);
  const length = answer.headers.get("content-length");
  if (body && !decodes && length !== undefined && /^\d+$/.test(length))
    noteBodyLength(out.body, Number(length));
  presentResponse(out, Self);
  immutableHeaders(out.headers);
  return out;
}

async function match(
  state: { backend: Backend; namespace: Uint8Array },
  args: unknown[],
): Promise<Response | undefined> {
  const input = requestArg(args, "match");
  const { ignoreMethod } = optionsArg(args, "match");
  if (state.backend.binding.service === undefined) throw new Error(DISALLOWED);
  const request = coerce(input);
  if (!ignoreMethod && request.method !== "GET") return undefined;
  const entry = entryOf(request, state.namespace);
  const service = serviceOf(state.backend);
  checkedUrl(request.url);
  const answer = await service.get(entry(), {
    range: textHeader(request.headers, "range"),
    ifNoneMatch: textHeader(request.headers, "if-none-match"),
    ifModifiedSince: textHeader(request.headers, "if-modified-since"),
  });
  return answer ? matched(answer, state.backend.Response) : undefined;
}

async function remove(
  state: { backend: Backend; namespace: Uint8Array },
  args: unknown[],
): Promise<boolean> {
  const input = requestArg(args, "delete");
  const { ignoreMethod } = optionsArg(args, "delete");
  if (state.backend.binding.service === undefined) throw new Error(DISALLOWED);
  const request = coerce(input);
  if (!ignoreMethod && request.method !== "GET") return false;
  const entry = entryOf(request, state.namespace);
  const service = serviceOf(state.backend);
  checkedUrl(request.url);
  return service.purge(entry());
}

/** Connection headers kj's `serializeResponse` does not write as the response's own. */
const CONNECTION_HEADERS = new Set([
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
  "content-length",
  "transfer-encoding",
]);

/**
 * A response's head as workerd serializes it for the service, read now: HTTP/1.1, the length of
 * its body when it is known as it is sent (no body: 0, given once known), then its own headers.
 */
function payloadHead(res: Response): (length: number | undefined) => Uint8Array {
  const status = `HTTP/1.1 ${res.status} ${utf8Bytes(reasonPhrase(res))}\r\n`;
  let fields = "";
  for (const [name, value] of byteEntries(res.headers))
    if (!CONNECTION_HEADERS.has(name)) fields += `${name}: ${value}\r\n`;
  return (length) =>
    stringBytes(
      `${status}${length === undefined ? "" : `Content-Length: ${length}\r\n`}${fields}\r\n`,
    );
}

function put(
  state: { backend: Backend; namespace: Uint8Array },
  args: unknown[],
): Promise<undefined> {
  let input: Request | string;
  let res: Response;
  try {
    input = requestArg(args, "put");
    const v = args[1];
    if (args.length < 2 || !(v instanceof HostResponse))
      throw new TypeError(
        "Failed to execute 'put' on 'Cache': parameter 2 is not of type 'Response'.",
      );
    res = v;
    if (res.type === "error") throw new TypeError("Cache is unable to store an error response");
  } catch (e) {
    return Promise.reject(e);
  }
  // At global scope workerd throws this one rather than reject.
  if (state.backend.binding.service === undefined) throw new Error(DISALLOWED);
  let request: CacheRequest;
  let body: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let first: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  try {
    request = coerce(input);
    if (request.method !== "GET") throw new TypeError("Cannot cache response to non-GET request.");
    if (res.status === 206)
      throw new TypeError("Cannot cache response to a range request (206 Partial Content).");
    if (hostGet(res.headers, "vary")?.includes("*"))
      throw new TypeError("Cannot cache response with 'Vary: *' header.");
    if (res.status === 304) return Promise.resolve(undefined);
    // Sent now, as workerd sends it to its serializer: the body is used when put() returns.
    if ((res as { webSocket?: unknown }).webSocket)
      throw new TypeError(
        'Worker tried to return a WebSocket in a response to a request which did not contain the header "Upgrade: websocket".',
      );
    if (res.bodyUsed)
      throw new TypeError(
        "Body has already been used. It can only be used once. Use tee() first if you need to read it twice.",
      );
    if (res.body?.locked) throw new TypeError("The ReadableStream has been locked to a reader.");
    body = res.body?.getReader();
    first = body?.read();
    first?.catch(() => {});
  } catch (e) {
    return Promise.reject(e);
  }
  const encoding = encodesBodyManually(res) ? null : hostGet(res.headers, "content-encoding");
  const encodes = encoding === "gzip" || encoding === "br";
  // workerd knows the length of a body it sends as it is, unless it is a stream: one it
  // serialized when the response was made (a FormData's) is read whole here, then measured.
  const known = !body ? 0 : encodes ? undefined : bodyLength(res.body);
  const head = payloadHead(res);
  const authorization = request.headers
    ? hostGet(request.headers, "authorization") !== null
    : false;
  const entry = entryOf(request, state.namespace);
  const reader = body;
  async function* bodyChunks(): AsyncGenerator<Uint8Array> {
    if (!reader || !first) return;
    for (let r = await first; !r.done; r = await reader.read()) yield bytesOf(r.value);
  }
  return (async () => {
    let service: CacheDirectory;
    try {
      service = serviceOf(state.backend);
      checkedUrl(request.url);
    } catch (e) {
      void reader?.cancel().catch(() => {});
      throw e;
    }
    const chunks = bodyChunks();
    const payload = (async function* () {
      if (known === WHOLE) {
        const whole: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of chunks) {
          whole.push(chunk);
          size += chunk.length;
        }
        yield head(size);
        yield* whole;
        return;
      }
      yield head(known);
      yield* encodes ? encoded(chunks, encoding as "gzip" | "br") : chunks;
    })();
    await service.put(entry(), payload, authorization);
    return undefined;
  })();
}

async function open(backend: Backend, args: unknown[]): Promise<object> {
  if (args.length === 0)
    throw new TypeError(
      "Failed to execute 'open' on 'CacheStorage': parameter 1 is not of type 'string'.",
    );
  const name = utf8Bytes(`${args[0]}`);
  // As workerd bounds the name it sends in a header.
  if (name.length >= 1024) throw new TypeError("Cache name is too long.");
  return newCache(backend, stringBytes(name));
}

// =======================================================================================
// The classes, shaped as workerd's

// Each class takes its name from an object literal's key, which a host's minifier keeps (a site's
// build): V8 names an object in its messages (`#<CacheStorage>`) by its constructor's own function
// name, which a minifier renames even where the `name` property is set, and folds `{ k: f }.k`
// back into `f` (`Object.values` it leaves). Test: test/p274-minified-names.

/** workerd's `Cache`: not constructible, its methods on its prototype. */
export const Cache = Object.values({
  // biome-ignore lint/complexity/useArrowFunction: a constructor, which `new` must reach
  Cache: function (): never {
    throw new TypeError("Illegal constructor");
  },
})[0] as unknown as { prototype: object };

/** workerd's `CacheStorage`: not constructible; `default` is each one's own. */
export const CacheStorage = Object.values({
  // biome-ignore lint/complexity/useArrowFunction: a constructor, which `new` must reach
  CacheStorage: function (): never {
    throw new TypeError("Illegal constructor");
  },
})[0] as unknown as { prototype: object };

/** A prototype of `methods` (enumerable, as jsg defines them), its `constructor` last. */
function prototypeOf(ctor: { prototype: object }, name: string, methods: object): object {
  const proto = {};
  for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(methods)))
    Object.defineProperty(proto, key, { ...d, enumerable: true });
  Object.defineProperty(proto, "constructor", {
    value: ctor,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(proto, Symbol.toStringTag, {
    value: name,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  return proto;
}

Cache.prototype = prototypeOf(Cache, "Cache", {
  add(..._args: unknown[]): never {
    cacheOf(this);
    throw unimplemented("add", "Cache");
  },
  addAll(..._args: unknown[]): never {
    cacheOf(this);
    throw unimplemented("addAll", "Cache");
  },
  delete(...args: unknown[]): Promise<boolean> {
    return remove(cacheOf(this), args);
  },
  match(...args: unknown[]): Promise<Response | undefined> {
    return match(cacheOf(this), args);
  },
  put(...args: unknown[]): Promise<undefined> {
    return put(cacheOf(this), args);
  },
  matchAll(..._args: unknown[]): never {
    cacheOf(this);
    throw unimplemented("matchAll", "Cache");
  },
  keys(..._args: unknown[]): never {
    cacheOf(this);
    throw unimplemented("keys", "Cache");
  },
});

CacheStorage.prototype = prototypeOf(CacheStorage, "CacheStorage", {
  open(...args: unknown[]): Promise<object> {
    return open(backendOf(this), args);
  },
  delete(..._args: unknown[]): never {
    backendOf(this);
    throw unimplemented("delete", "CacheStorage");
  },
  match(..._args: unknown[]): never {
    backendOf(this);
    throw unimplemented("match", "CacheStorage");
  },
  has(..._args: unknown[]): never {
    backendOf(this);
    throw unimplemented("has", "CacheStorage");
  },
  keys(..._args: unknown[]): never {
    backendOf(this);
    throw unimplemented("keys", "CacheStorage");
  },
});

function newCache(backend: Backend, namespace: Uint8Array): object {
  const cache = Object.create(Cache.prototype) as object;
  cacheStates.set(cache, { backend, namespace });
  return cache;
}

function newStorage(backend: Backend): object {
  const storage = Object.create(CacheStorage.prototype) as object;
  storages.set(storage, backend);
  Object.defineProperty(storage, "default", {
    value: newCache(backend, new Uint8Array(0)),
    writable: false,
    enumerable: true,
    configurable: true,
  });
  return storage;
}

// =======================================================================================
// Wiring

/** A Worker's cache binding, refusing I/O as at global scope until `bindCaches()`. */
export function createCacheBinding(): CacheBinding {
  return { service: undefined };
}

/** Points `binding` at `service` (null: no cache configured), once the Worker's module ran. */
export function bindCaches(binding: CacheBinding, service: CacheDirectory | null): void {
  binding.service = service;
}

/** The `caches` this copy of the module made over each binding, by the class of its matches. */
const madeStorages = new WeakMap<CacheBinding, Map<unknown, object>>();

/**
 * The `caches` of code whose cache binding is `binding` and whose `Response` is `Response` (its
 * matches are of that class), of this copy's `CacheStorage` and `Cache`, the ones that code sees.
 * Without a binding, one with no cache configured.
 */
export function workerCaches(binding: CacheBinding | undefined, Response: unknown): object {
  if (!binding) return newStorage({ binding: { service: null }, Response });
  const made = madeStorages.get(binding) ?? new Map<unknown, object>();
  madeStorages.set(binding, made);
  const storage = made.get(Response) ?? newStorage({ binding, Response });
  made.set(Response, storage);
  return storage;
}

/** The `caches` of code that has no cache (a Worker Loader's): `No Cache was configured`. */
export const unconfiguredCaches = newStorage({
  binding: { service: null },
  Response: WorkersResponse,
});

/** Each runtime's cache service (createProjectRuntime registers it). */
const services = new WeakMap<object, CacheDirectory>();

export function setCacheService(runtime: object, service: CacheDirectory): void {
  services.set(runtime, service);
}

/** The cache service of `runtime`, or null where it has none. */
export const cacheServiceOf = (runtime: object): CacheDirectory | null =>
  services.get(runtime) ?? null;
