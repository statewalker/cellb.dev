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
 *   HIT`, immutable headers (a clone's too), and a body decompressed as it is read, which a server
 *   sends as it was stored while nothing read it. A range or a conditional request gets the
 *   service's 206, 304 or 416.
 * - `delete()` says whether a fresh entry was there.
 * - A key is the request's URL with its fragment, or its `cf.cacheKey`; a cache's name is its
 *   UTF-8, the default cache's none (`open("")` too).
 *
 * The Worker's `caches` are kept where its scope's cache binding says (worker-scope.ts), which
 * points at its runtime's cache service once its module was evaluated: before that, at global
 * scope, a match, put or delete is refused as workerd refuses I/O there. Code without a cache
 * service (a Worker Loader's) gets workerd's `No Cache was configured`.
 */

import { isWorkerStream, sentBody } from "../ws/body-chunks.js";
import { bodyCodingOf, bytesOf, decodedOnRead, encoded } from "../ws/body-codings.js";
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
import { type CacheAnswer, type CacheService, entryName, stringBytes } from "./cache-directory.js";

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
  service: CacheService | null | undefined;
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
function serviceOf(backend: Backend): CacheService {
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
  // The stored bytes have the length the service gave them.
  const length = answer.headers.get("content-length");
  if (body && length !== undefined && /^\d+$/.test(length)) noteBodyLength(body, Number(length));
  // A body stored in a coding workerd knows reads decoded, and a server sends the stored bytes as
  // they are, with their length (`decodedOnRead`): workerd's pump of such a body into an answer of
  // the same coding passes them through (statewalker/cellb.dev#607).
  const coding = body ? bodyCodingOf(hostGet(headers, "content-encoding")) : undefined;
  if (body && coding) body = decodedOnRead(body, coding);
  const out = new CellsResponse(body, {
    status: answer.status,
    statusText: hostReasonBytes(utf8Bytes(answer.text)),
    headers,
  });
  withStatusText(out, answer.text);
  // The service's body, which workerd's server writes once the handler is done (deferred
  // proxying), as a subrequest's; read as it was stored, it has the length the service gave it.
  noteProxiedBody(out.body);
  if (body && !coding && length !== undefined && /^\d+$/.test(length))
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
  const had = await service.purge(entry());
  // An outcome the service does not know (a cluster's cache: its 500), as api/cache.c++ takes
  // a PURGE answered neither 200 nor 404.
  if (had === undefined) throw new Error("Unable to delete cached response.");
  return had;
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
    // A stream Worker code gave, as workerd's pump reads it: a string as its UTF-8, a value that
    // is no bytes nor text failing the put (ws/body-chunks.ts).
    body = (
      isWorkerStream(res.body) ? sentBody(res.body as ReadableStream, "error") : res.body
    )?.getReader();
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
    let service: CacheService;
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
export function bindCaches(binding: CacheBinding, service: CacheService | null): void {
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
const services = new WeakMap<object, CacheService>();

export function setCacheService(runtime: object, service: CacheService): void {
  services.set(runtime, service);
}

/** The cache service of `runtime`, or null where it has none. */
export const cacheServiceOf = (runtime: object): CacheService | null =>
  services.get(runtime) ?? null;
