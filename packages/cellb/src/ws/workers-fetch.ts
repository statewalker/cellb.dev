/**
 * workerd's `Request` and `Response` for Worker code (statewalker/cellb.dev#530), over the host's
 * own: their headers and status texts hold any text, kept by the host as its UTF-8, one
 * character per byte (fetch-text.ts). Worker code gets these classes as its globals; a host
 * Request or Response it receives (an incoming request, a `fetch()` result, a stub's answer) is
 * one of them by its prototype alone (`presentRequest`, `presentResponse`), and what goes back to
 * the host is the host's bytes (`hostRequest`, `hostResponse`), the very object when it holds
 * ASCII alone.
 */

import { guardWorkerSignal } from "../core/dispatch-exceptions.js";
import {
  cancelSignalOf,
  currentEvent,
  never,
  type StatelessEvent,
  unlessTornDown,
} from "../core/event-work.js";
import { type GlobalScopeState, refuseAtGlobalScope } from "../core/io-context.js";
import { blobTypeAsWorkerd } from "./blob-type.js";
import { handedOn, isWorkerStream, markWorkerStream, sentBody } from "./body-chunks.js";
import { bodyCodingOf, decodedOnRead, encodedSourceOf, encodedStream } from "./body-codings.js";
import { bodyErrorsAsWorkerd } from "./body-errors.js";
import {
  bodyLength,
  carryBodyLength,
  noteBodyLength,
  noteProxiedBody,
  proxiedBody,
} from "./body-length.js";
import {
  byteEntries,
  checkStatusText,
  copyHostHeaders,
  holdsNonAscii,
  hostGet,
  hostHeadersOf,
  hostReasonBytes,
  immutableHeaders,
  inherits,
  isImmutableHeaders,
  nonAscii,
  presentHeaders,
  presentsText,
  textInitBytes,
  utf8Bytes,
  utf8Text,
  WorkersHeaders,
  wtf8Bytes,
} from "./fetch-text.js";
import {
  ignoredForSubrequests,
  ignoreForSubrequests,
  markNeverAborts,
  neverAborts,
  signalFor,
  takesIgnoredSignal,
} from "./request-signal.js";
import { CellsResponse, type CfWebSocket } from "./server.js";
import { CellsRequest } from "./upgrade.js";
import { followsSignal, tunneledAbort, WorkersAbortSignal } from "./workers-abort.js";

/** The host's own classes, as this module sees them (it is external to user bundles). */
const HostRequest = globalThis.Request;
const HostResponse = globalThis.Response;
const HostHeaders = globalThis.Headers;
const { has: hostHas, set: hostSet } = HostHeaders.prototype;
const hostStatusText = Object.getOwnPropertyDescriptor(HostResponse.prototype, "statusText")
  ?.get as (this: Response) => string;
const hostRedirect = Object.getOwnPropertyDescriptor(HostRequest.prototype, "redirect")?.get as (
  this: Request,
) => RequestRedirect;

/**
 * Status texts Worker code sees that are not the text of the bytes the host holds: one with a DEL
 * (workerd takes it, a host's Response does not), and a received reason phrase that is not ASCII
 * (workerd reads it as ""; the host's client decodes it).
 */
const statusTexts = new WeakMap<Response, string>();

/** The status text Worker code sees for `res` (a host Response holds bytes). */
export function statusTextOf(res: Response): string {
  return statusTexts.get(res) ?? utf8Text(hostStatusText.call(res));
}

/** The bytes of `res`'s status text that a host Response can hold. */
function statusBytesOf(res: Response): string {
  const text = statusTexts.get(res);
  return text === undefined ? hostStatusText.call(res) : hostReasonBytes(utf8Bytes(text));
}

/**
 * Responses whose status text was set to "" (by Worker code, or by a server's status line): on
 * workerd their `statusText` holds "" rather than none, so they cross a Worker boundary and reach
 * a client with an empty reason phrase (`HTTP/1.1 404 `). A response whose status text is unset
 * reads "" as well, and is sent with workerd's default reason phrase (`defaultStatusText`).
 */
const emptyStatusTexts = new WeakSet<Response>();

/** Whether `res` has a status text of its own: workerd's `statusText` is not none. */
export const hasStatusText = (res: Response): boolean =>
  emptyStatusTexts.has(res) || statusTextOf(res) !== "";

/** workerd's reason phrases for the statuses it knows (api/http.c++'s defaultStatusText). */
const REASON_PHRASES: Record<number, string> = {
  100: "Continue",
  101: "Switching Protocols",
  102: "Processing",
  103: "Early Hints",
  200: "OK",
  201: "Created",
  202: "Accepted",
  203: "Non-Authoritative Information",
  204: "No Content",
  205: "Reset Content",
  206: "Partial Content",
  207: "Multi-Status",
  208: "Already Reported",
  226: "IM Used",
  300: "Multiple Choices",
  301: "Moved Permanently",
  302: "Found",
  303: "See Other",
  304: "Not Modified",
  305: "Use Proxy",
  307: "Temporary Redirect",
  308: "Permanent Redirect",
  400: "Bad Request",
  401: "Unauthorized",
  402: "Payment Required",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  406: "Not Acceptable",
  407: "Proxy Authentication Required",
  408: "Request Timeout",
  409: "Conflict",
  410: "Gone",
  411: "Length Required",
  412: "Precondition Failed",
  413: "Payload Too Large",
  414: "URI Too Long",
  415: "Unsupported Media Type",
  416: "Range Not Satisfiable",
  417: "Expectation Failed",
  418: "I'm a teapot",
  421: "Misdirected Request",
  422: "Unprocessable Entity",
  423: "Locked",
  424: "Failed Dependency",
  426: "Upgrade Required",
  428: "Precondition Required",
  429: "Too Many Requests",
  431: "Request Header Fields Too Large",
  451: "Unavailable For Legal Reasons",
  500: "Internal Server Error",
  501: "Not Implemented",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
  505: "HTTP Version Not Supported",
  506: "Variant Also Negotiates",
  507: "Insufficient Storage",
  508: "Loop Detected",
  510: "Not Extended",
  511: "Network Authentication Required",
};

/**
 * The reason phrase workerd sends for `status` when the response has no status text of its own:
 * its own for a status it knows, else the status's class (`299 Successful`, `599 Server Error`),
 * else "" (`Response.error()`'s 0).
 */
export function defaultStatusText(status: number): string {
  const known = REASON_PHRASES[status];
  if (known !== undefined) return known;
  if (status >= 200 && status < 300) return "Successful";
  if (status >= 300 && status < 400) return "Redirection";
  if (status >= 400 && status < 500) return "Client Error";
  if (status >= 500 && status < 600) return "Server Error";
  return "";
}

/**
 * The reason phrase `res` crosses a Worker boundary and reaches a client with (workerd's
 * `Response::getReasonPhrase()`): its status text, else the status's default.
 */
export const reasonPhrase = (res: Response): string =>
  hasStatusText(res) ? statusTextOf(res) : defaultStatusText(res.status);

/**
 * Whether a status line carries `text` as it is, from one host to another: printable ASCII, not
 * empty (a reader takes an empty reason phrase for none, and decodes other bytes its own way).
 */
export const lineCarries = (text: string): boolean => /^[\t\x20-\x7e]+$/.test(text);

/**
 * `res` with the status text `text` for Worker code, without a copy: what a link carried beside
 * its status line (`lineCarries`), an empty one too.
 */
export function withStatusText<R extends Response>(res: R, text: string): R {
  if (statusTextOf(res) !== text) statusTexts.set(res, text);
  if (text === "") emptyStatusTexts.add(res);
  return res;
}

/** RequestInit's members, read one by one from an init that is not a plain object (a Request). */
const REQUEST_INIT = [
  "method",
  "headers",
  "body",
  "referrer",
  "referrerPolicy",
  "mode",
  "credentials",
  "cache",
  "redirect",
  "integrity",
  "keepalive",
  "signal",
  "window",
  "duplex",
  "priority",
] as const;

/**
 * Redirect modes Worker code reads that are not the host request's own: an incoming request's
 * ("manual" on workerd, whatever the host made it with), and a copy's of one.
 */
const redirectModes = new WeakMap<Request, RequestRedirect>();

/** The redirect mode Worker code reads on `req` (workerd's `Request.redirect`). */
export const redirectModeOf = (req: Request): RequestRedirect =>
  redirectModes.get(req) ?? hostRedirect.call(req);

/**
 * The `cache` mode of each request that has one (workerd's `cacheMode`: "no-store", "no-cache",
 * "reload"). The host's Request never gets one: what a mode makes workerd send is sent here
 * (`addCacheHeaders`, `cfBlobOf`), and a host's own mode would add its own headers.
 */
const cacheModes = new WeakMap<Request, RequestCache>();

/**
 * The `cf` of each request made with one, or from a request that had one: workerd's copy of it
 * (`CfProperty::deepClone`, a JSON copy). A request that arrived holds the one it came with as
 * its own property (`withCf`, an incoming request's peer).
 */
const cfs = new WeakMap<Request, object>();

/**
 * The `cf` Worker code reads on `req`: its own (an incoming request's), else its copy (a host copy
 * of a request, `hostRequest`, keeps the copy's).
 */
const cfOf = (req: Request): object | undefined => {
  const cf = (req as { cf?: unknown }).cf ?? cfs.get(req);
  return cf !== null && typeof cf === "object" ? cf : undefined;
};

/** A JSON copy of `value` (workerd's `jsonClone`), as a new object Worker code may change. */
const jsonCopy = (value: object): object => JSON.parse(JSON.stringify(value)) as object;

/**
 * A dictionary's `cf` as workerd reads it (`jsg::V8Ref<v8::Object>`): any object, an Array or a
 * function too (whose JSON copy then fails), else a TypeError naming the dictionary (`dict`).
 */
function cfMember(value: unknown, dict: string): object | undefined {
  if (value === undefined) return undefined;
  if ((typeof value === "object" && value !== null) || typeof value === "function") return value;
  throw new TypeError(
    `Incorrect type for the 'cf' field on '${dict}': the provided value is not of type 'Object'.`,
  );
}

/**
 * The `cf` of responses Worker code made with one (workerd's `Response::getCf`): a JSON copy of
 * their init's, or of the response they were made from. A Fetcher's answer has none.
 */
const responseCfs = new WeakMap<Response, object>();

/** `value` and everything it holds frozen (workerd freezes the `cf` it parses for a request). */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

/** The methods kj knows (kj::HttpMethod), the only ones workerd's Request takes. */
const KJ_METHODS = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "DELETE",
  "PATCH",
  "PURGE",
  "OPTIONS",
  "TRACE",
  "COPY",
  "LOCK",
  "MKCOL",
  "MOVE",
  "PROPFIND",
  "PROPPATCH",
  "SEARCH",
  "UNLOCK",
  "ACL",
  "REPORT",
  "MKACTIVITY",
  "CHECKOUT",
  "MERGE",
  "MSEARCH",
  "NOTIFY",
  "SUBSCRIBE",
  "UNSUBSCRIBE",
  "QUERY",
  "BAN",
]);

/** The methods the Fetch standard upper-cases, the only ones without `upper_case_all_http_methods`. */
const STANDARD_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"]);

/** `text` with its ASCII letters upper-cased, as workerd's `toUpper` (no other letter changes). */
const asciiUpper = (text: string): string => text.replace(/[a-z]+/g, (s) => s.toUpperCase());

/**
 * workerd's Request reading a method: CONNECT refused in any case; a method kj knows as it is
 * (`PATCH`), or upper-cased: every one kj knows under `upper_case_all_http_methods`
 * (`upperCaseAll`), else only the six the Fetch standard names (`get`, not `patch`). Anything else
 * is refused (`M-SEARCH`, `TRACK`, `foo`), as kj parses no other method.
 */
function methodValue(value: unknown, upperCaseAll: boolean): string {
  const text = String(value);
  const upper = asciiUpper(text);
  if (upper !== "CONNECT") {
    if (KJ_METHODS.has(text)) return text;
    if (KJ_METHODS.has(upper) && (upperCaseAll || STANDARD_METHODS.has(upper))) return upper;
  }
  throw new TypeError(`Invalid HTTP method string: ${text}`);
}

/**
 * workerd's check of a request's `cache` (`RequestInitializerDict::validate`): refused without
 * `cache_option_enabled`; else "no-store", "no-cache" under `cache_no_cache_enabled` and "reload"
 * under `cache_reload_enabled`, as given (no other case).
 */
function cacheValue(value: unknown, policy: RedirectPolicy): RequestCache {
  if (policy.cacheOption === false)
    throw new Error("The 'cache' field on 'RequestInitializerDict' is not implemented.");
  const text = String(value);
  const taken =
    text === "no-store" ||
    (text === "no-cache" && policy.cacheNoCache !== false) ||
    (text === "reload" && policy.cacheReload === true);
  if (!taken) throw new TypeError(`Unsupported cache mode: ${text}`);
  return text as RequestCache;
}

/**
 * workerd's check of a request's `cf` (`RequestInitializerDict::validate`): `cacheControl` goes
 * with neither `cacheTtl` nor a `cache` mode (`cacheGiven`).
 */
function checkCf(cf: object | undefined, cacheGiven: boolean): void {
  const { cacheControl, cacheTtl } = (cf ?? {}) as { cacheControl?: unknown; cacheTtl?: unknown };
  if (cacheControl === undefined) return;
  if (cacheTtl !== undefined)
    throw new TypeError(
      "The 'cacheControl' and 'cacheTtl' options on cf are mutually exclusive. Use 'cacheControl' for explicit Cache-Control header directives, or 'cacheTtl' for a simplified TTL, but not both.",
    );
  if (cacheGiven)
    throw new TypeError(
      "The 'cacheControl' option on cf cannot be used together with the 'cache' request option. The 'cache' option ('no-store'/'no-cache') maps to cache TTL behavior internally, which conflicts with explicit Cache-Control directives.",
    );
}

/**
 * The redirect mode the host's own fetch reads on `req`: an incoming request's, and its copies',
 * is the host's default ("follow"), whatever Worker code reads (`redirectModeOf`).
 */
export const hostRedirectOf = (req: Request): RequestRedirect => hostRedirect.call(req);

/**
 * `req` as a request that arrived (a client's, or one a Fetcher's caller sent): its redirect mode
 * is "manual", as workerd gives every incoming request, so a Fetcher it is passed on to hands a
 * redirect back rather than following it (statewalker/cellb.dev#532).
 */
export function incomingRequest<R extends Request>(req: R): R {
  return withRedirectMode(req, "manual");
}

/** `req` with the redirect mode Worker code reads (a copy's from another realm), if given. */
export function withRedirectMode<R extends Request>(req: R, mode: RequestRedirect | undefined): R {
  if (mode !== undefined && mode !== hostRedirect.call(req)) redirectModes.set(req, mode);
  return req;
}

/**
 * workerd's `parseRedirect`: "follow" and "manual" in any ASCII case; "error" only under
 * `fetch_redirect_error` (`acceptsError`), and then only as it is.
 */
function redirectValue(value: unknown, acceptsError: boolean): RequestRedirect {
  const text = String(value);
  if (/^follow$/i.test(text)) return "follow";
  if (/^manual$/i.test(text)) return "manual";
  if (!acceptsError)
    throw new TypeError(
      'Invalid redirect value. Use "follow" or "manual". To use "error", enable the fetch_redirect_error compatibility flag.',
    );
  if (text === "error") return "error";
  throw new TypeError('Invalid redirect value, must be one of "follow", "manual", or "error".');
}

/**
 * Whether `value` is a String object (V8's `IsStringObject`), which workerd takes as its text:
 * `String.prototype.valueOf` reads only those.
 */
function isStringObject(value: object): boolean {
  try {
    String.prototype.valueOf.call(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the host and workerd take `body` as it is (Body::Initializer's types before its
 * iterables): a stream, a buffer, a Blob, FormData, URLSearchParams.
 */
const hostBody = (body: object): boolean =>
  body instanceof ReadableStream ||
  body instanceof ArrayBuffer ||
  ArrayBuffer.isView(body) ||
  body instanceof Blob ||
  body instanceof FormData ||
  body instanceof URLSearchParams;

const objectToString = Object.prototype.toString;
const objectToPrimitive = (Object.prototype as { [Symbol.toPrimitive]?: unknown })[
  Symbol.toPrimitive
];

type BodyMembers = {
  [Symbol.iterator]?: unknown;
  [Symbol.toPrimitive]?: unknown;
  toString?: unknown;
};

/**
 * The iterator workerd reads a body from (`AsyncGeneratorIgnoringStrings`): the one its
 * `Symbol.asyncIterator` method (`asyncMethod`) gives, else its `Symbol.iterator`'s, unless
 * `override` (fetch_iterable_type_support_override_adjustment) takes an object that is not an
 * Array, with a `toString` or `Symbol.toPrimitive` that is not Object.prototype's, as its text.
 * None when the method gives no object.
 */
function bodyIterator(
  body: object,
  asyncMethod: unknown,
  override: boolean,
): Iterator<unknown> | AsyncIterator<unknown> | undefined {
  const members = body as BodyMembers;
  let method = asyncMethod;
  if (method === undefined || method === null) {
    if (
      override &&
      !Array.isArray(body) &&
      (members.toString !== objectToString || members[Symbol.toPrimitive] !== objectToPrimitive)
    )
      return undefined;
    method = members[Symbol.iterator];
  }
  if (typeof method !== "function") return undefined;
  const iterator: unknown = method.call(body);
  return (typeof iterator === "object" && iterator !== null) || typeof iterator === "function"
    ? (iterator as Iterator<unknown>)
    : undefined;
}

/**
 * The stream workerd reads an iterable body from (`JsReadableStream::from`): one `next()` per
 * read, none before the first (a high-water mark of 0); a value that is a promise is awaited, then
 * enqueued as it is (bytes are what a body's reader takes); cancelling the stream calls the
 * iterator's `return()` with the reason.
 */
function iterableStream(iterator: Iterator<unknown> | AsyncIterator<unknown>): ReadableStream {
  return new ReadableStream(
    {
      async pull(controller) {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(await next.value);
      },
      async cancel(reason) {
        await iterator.return?.(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * Bodies made of a text with a lone surrogate (`textBody`): the bytes workerd writes for it, which
 * a body of text has the content type of (`text/plain;charset=UTF-8`, `withTextType`).
 */
const wtf8Texts = new WeakSet<Uint8Array>();

/**
 * A text body as workerd's Body holds it (jsg's `kj::String`): the text itself, for the host,
 * unless it holds a lone surrogate, which workerd writes as WTF-8 (`61 ed a0 80 62` for
 * "a\ud800b") and the host as U+FFFD: then those bytes (statewalker/cellb.dev#568).
 */
function textBody(text: string): string | Uint8Array {
  const bytes = wtf8Bytes(text);
  if (!bytes) return text;
  wtf8Texts.add(bytes);
  return bytes;
}

/**
 * The content type of a body of text (`text/plain;charset=UTF-8`) added to `headers` (a host's,
 * which the body's request or response holds) unless they hold one, as the host adds it for a
 * text: for a body `bodyValue` made of a text's bytes (`wtf8Texts`).
 */
function typedAsText(body: unknown, headers: Headers): void {
  if (!(body instanceof Uint8Array) || !wtf8Texts.has(body)) return;
  if (!hostHas.call(headers, "content-type"))
    hostSet.call(headers, "content-type", "text/plain;charset=UTF-8");
}

/**
 * `init` (a host's, of a text body made of its bytes: `text`) as the host's fetch takes it, with
 * the text's content type in the headers it sends (`typedAsText`): its own, else those of the
 * request it copies (`from`), as the host's Request takes them.
 */
function textTypedInit(
  init: RequestInit | undefined,
  text: Uint8Array | undefined,
  from: Request | undefined,
): RequestInit | undefined {
  if (!text || !init) return init;
  const given = init.headers ?? from?.headers;
  const headers = given instanceof HostHeaders ? copyHostHeaders(given) : new HostHeaders(given);
  typedAsText(text, headers);
  return { ...init, headers };
}

/**
 * A body as workerd's Request and Response read it under the project's flags (`policy`), for the
 * host: under `fetch_iterable_type_support` an iterable or async iterable is a stream of its
 * values (`bodyIterator`, `iterableStream`); an object the host would read as an async iterable
 * (Node does) and workerd does not is its text. A text is the host's as it is, unless workerd's
 * bytes for it differ (`textBody`). Anything else is the host's to read as workerd reads it: a
 * buffer, a stream, a Blob, FormData or URLSearchParams as it is, another value as its text
 * (Arrays included, without the flag).
 */
export function bodyValue(body: unknown, policy: RedirectPolicy = {}): unknown {
  if (typeof body === "string") return textBody(body);
  if (body === null || (typeof body !== "object" && typeof body !== "function")) return body;
  // A stream's values are Worker code's, which workerd reads as it reads them (body-chunks.ts).
  if (hostBody(body)) return body instanceof ReadableStream ? markWorkerStream(body) : body;
  // Its text, read once here as the host would read it (ToString).
  if (isStringObject(body)) return textBody(String(body));
  const asyncMethod = (body as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator];
  if (policy.iterableBodies !== false) {
    const iterator = bodyIterator(body, asyncMethod, policy.iterableOverride !== false);
    if (iterator) return markWorkerStream(iterableStream(iterator));
  }
  return textBody(String(body));
}

/** A RequestInit read as workerd's Request reads it. */
interface CheckedInit {
  /** The init as the host's Request takes it. */
  host: RequestInit | undefined;
  /** Its `cache`, checked (workerd's `cacheMode`), which the host's Request never gets. */
  cache?: RequestCache;
  /** Its `cf`, as given. */
  cf?: object;
  /** The bytes of its text body, which the host takes without a text's content type (`textBody`). */
  text?: Uint8Array;
  /** Its `encodeResponseBody`, checked (workerd's `responseBodyEncoding`). */
  encodeResponseBody?: "automatic" | "manual";
}

/**
 * An init's `encodeResponseBody` as workerd's dictionary takes it (a string, `"automatic"` or
 * `"manual"`), else workerd's TypeError.
 */
function encodeResponseBodyValue(value: unknown): "automatic" | "manual" {
  const text = `${value}`;
  if (text === "automatic" || text === "manual") return text;
  throw new TypeError(`encodeResponseBody: unexpected value: ${text}`);
}

/**
 * `init` as workerd's Request reads it under the project's flags (`policy`), and as the host's
 * Request takes it. workerd checks the dictionary first (`RequestInitializerDict::validate`): its
 * `cache` (`cacheValue`), then its `cf` against it (`checkCf`), then its `encodeResponseBody`
 * (`encodeResponseBodyValue`); then its constructor reads the method (`methodValue`: the host gets
 * workerd's name for it), the headers and the redirect mode.
 * The host gets the headers as the bytes a host Request holds, in a host Headers (Worker code
 * wrote them as text: a record, pairs, or a Headers of these classes, which gives text), the
 * `redirect` spelled as workerd's (`redirectValue`), and no `cache`. An object that is not a plain
 * one gives its members read one by one, as the host reads a dictionary; a Request given as the
 * init is copied unchecked, its host redirect mode (`hostRedirectOf`: Worker code reads the copy's
 * own, `requestTraits`). A host Headers goes as it is, so an init converted once is not converted
 * again. The body, read first as workerd's dictionary reads it, is the host's as workerd reads it
 * (`bodyValue`), with `duplex: "half"` when that is a stream: workerd takes a stream without it,
 * the host's Request and fetch() (Node's) refuse one.
 */
export function hostRequestInit(
  init?: RequestInit | null,
  policy: RedirectPolicy = {},
): CheckedInit {
  if (init === undefined || init === null || typeof init !== "object")
    return { host: init ?? undefined };
  const proto = Object.getPrototypeOf(init);
  const plain = proto === Object.prototype || proto === null;
  const request = !plain && init instanceof HostRequest;
  const givenBody = request ? undefined : init.body;
  const body = givenBody === undefined ? undefined : (bodyValue(givenBody, policy) as BodyInit);
  const duplex =
    body instanceof ReadableStream && (init as { duplex?: unknown }).duplex === undefined;
  // Its type checked as the dictionary is read, before `validate()` checks its `cache`.
  const cf = cfMember(
    request ? undefined : (init as { cf?: unknown }).cf,
    "RequestInitializerDict",
  );
  const givenCache = request ? undefined : init.cache;
  const cache = givenCache === undefined ? undefined : cacheValue(givenCache, policy);
  checkCf(cf, givenCache !== undefined);
  const givenEncoding = request
    ? undefined
    : (init as { encodeResponseBody?: unknown }).encodeResponseBody;
  const encodeResponseBody =
    givenEncoding === undefined ? undefined : encodeResponseBodyValue(givenEncoding);
  const givenMethod = request ? undefined : init.method;
  const method =
    givenMethod === undefined
      ? undefined
      : methodValue(givenMethod, policy.upperCaseMethods !== false);
  const headers = init.headers;
  const bytes = headers === undefined ? undefined : hostHeadersOf(headers);
  const given = request ? undefined : init.redirect;
  const redirect = request
    ? hostRedirect.call(init as Request)
    : given === undefined
      ? undefined
      : redirectValue(given, policy.redirectError === true);
  const text = body instanceof Uint8Array && wtf8Texts.has(body) ? body : undefined;
  const checked = {
    ...(cache && { cache }),
    ...(cf && { cf }),
    ...(encodeResponseBody && { encodeResponseBody }),
    ...(text && { text }),
  };
  // The host reads a Request's members through its getters: `redirect` gives Worker code's mode,
  // `cache` workerd's.
  const same = request
    ? redirect === redirectModeOf(init as Request) && !cacheModes.has(init as Request)
    : redirect === given &&
      method === givenMethod &&
      givenCache === undefined &&
      body === givenBody &&
      !duplex;
  if (bytes === headers && same) return { host: init, ...checked };
  if (plain) {
    const out: RequestInit = { ...init };
    delete out.cache;
    if (body !== undefined) out.body = body;
    if (duplex) (out as { duplex?: string }).duplex = "half";
    if (method !== undefined) out.method = method;
    if (bytes !== undefined) out.headers = bytes;
    if (redirect !== undefined) out.redirect = redirect;
    return { host: out, ...checked };
  }
  const dict: Record<string, unknown> = {};
  for (const k of REQUEST_INIT) {
    // A Request's body is copied as it is (`givenBody` is read from a dictionary alone).
    if (k === "headers" || k === "redirect" || k === "cache" || (k === "body" && !request))
      continue;
    const v = (init as Record<string, unknown>)[k];
    if (v !== undefined) dict[k] = v;
  }
  if (body !== undefined) dict.body = body;
  if (duplex || (dict.body instanceof ReadableStream && dict.duplex === undefined))
    dict.duplex = "half";
  if (method !== undefined) dict.method = method;
  if (bytes !== undefined) dict.headers = bytes;
  if (redirect !== undefined) dict.redirect = redirect;
  return { host: dict as RequestInit, ...checked };
}

/** Whether a request body is a stream, which a redirect cannot send again (workerd's one-time body). */
const streamed = (body: unknown): boolean =>
  body instanceof ReadableStream ||
  (typeof body === "object" &&
    body !== null &&
    typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function");

/**
 * Requests whose body a redirect can send again (workerd's `canRewindBody`): made from a buffer
 * (text, bytes, a Blob, FormData, URLSearchParams) or from a request that was.
 */
const rewindable = new WeakSet<Request>();

/** What workerd's Request keeps beside the host's: read from its input and init. */
interface RequestTraits {
  mode: RequestRedirect;
  rewinds: boolean;
  cache?: RequestCache;
  cf?: object;
  /** `encodeResponseBody: "manual"`: its answer's body is the bytes as they are sent. */
  manual: boolean;
}

/**
 * Requests made with `encodeResponseBody: "manual"` (workerd's `responseBodyEncoding` MANUAL), or
 * with a Request that was as their init, or cloned from one: a fetch of one gives the answer's
 * bytes as the far side sends them, still encoded as its `Content-Encoding` says, and a server
 * sends them on as they are. A request made from one as its input is not (workerd's constructor
 * does not copy it from there), so neither is `fetch(request)`'s.
 */
const manualResponses = new WeakSet<Request>();

/** Whether a fetch of `req` gives its answer's bytes as they are sent (`manualResponses`). */
export const takesResponseBodyAsSent = (req: Request): boolean => manualResponses.has(req);

/**
 * The URLs Worker code reads on requests whose URL holds credentials, which workerd's Request
 * takes and a host's refuses: the host's holds the URL without them, as a Fetcher sends it.
 */
const credentialedUrls = new WeakMap<Request, string>();

/** `input`'s URL if it holds credentials (`http://user:pass@host/`), else undefined. */
function credentialedUrl(input: RequestInfo | URL): string | undefined {
  if (input instanceof HostRequest) return credentialedUrls.get(input);
  const href = String(input);
  if (!href.includes("@") || !URL.canParse(href)) return undefined;
  const url = new URL(href);
  return url.username || url.password ? url.href : undefined;
}

/** `url` without its credentials, as the host's Request takes it. */
function withoutCredentials(url: string): string {
  const u = new URL(url);
  u.username = "";
  u.password = "";
  return u.href;
}

/**
 * The redirect mode, rewindable body, cache mode and `cf` a request made from `input` and `init`
 * (`checked`: `hostRequestInit`'s reading of it) has, read before the host's constructor takes the
 * input's body: workerd's Request constructor. A member the init gives replaces the input's; a
 * Request given as the init replaces them all, as workerd copies one.
 */
function requestTraits(
  input: RequestInfo | URL,
  init: RequestInit | null | undefined,
  checked: CheckedInit,
): RequestTraits {
  const from = input instanceof HostRequest ? input : undefined;
  const fromMode = (): RequestRedirect => (from ? redirectModeOf(from) : "follow");
  const fromRewinds = (): boolean => !from || from.body === null || rewindable.has(from);
  const fromCache = from && cacheModes.get(from);
  const fromCf = from && cfOf(from);
  if (init === undefined || init === null || typeof init !== "object")
    return {
      mode: fromMode(),
      rewinds: fromRewinds(),
      cache: fromCache,
      cf: fromCf,
      manual: false,
    };
  if (init instanceof HostRequest)
    return {
      mode: redirectModeOf(init),
      rewinds: init.body === null || rewindable.has(init),
      cache: cacheModes.get(init),
      cf: cfOf(init),
      manual: manualResponses.has(init),
    };
  const body = checked.host?.body;
  return {
    mode: checked.host?.redirect ?? fromMode(),
    rewinds: body === undefined ? fromRewinds() : !streamed(body),
    cache: checked.cache ?? fromCache,
    cf: checked.cf ?? fromCf,
    manual: checked.encodeResponseBody === "manual",
  };
}

/**
 * The `cf` of `req` as workerd keeps it (`cfOf`): an incoming request's own, else the JSON copy
 * of the one it was made with or copied from. What the Cache API reads its `cacheKey` from.
 */
export const requestCf = (req: Request): unknown => cfOf(req);

/**
 * `init` with `signal` as its signal, a Request as init read into a dictionary first; `undefined`
 * leaves it as it is.
 */
function withSignal(
  init: RequestInit | undefined,
  signal: AbortSignal | null | undefined,
): RequestInit | undefined {
  if (signal === undefined) return init;
  if (init === undefined) return { signal };
  const proto = Object.getPrototypeOf(init);
  if (proto === Object.prototype || proto === null) return { ...init, signal };
  const dict: Record<string, unknown> = {};
  for (const k of REQUEST_INIT) {
    const v = (init as Record<string, unknown>)[k];
    if (v !== undefined) dict[k] = v;
  }
  dict.signal = signal;
  return dict as RequestInit;
}

/**
 * `init` as the host sends `sent` with it in a stateless `event`: its signal (the init's, else the
 * request's) also aborting when the event is torn down, which cancels the subrequest
 * (core/event-work.ts). Outside one, `init` as it is.
 */
function withCancel(
  init: RequestInit | undefined,
  sent: unknown,
  event: StatelessEvent | undefined,
): RequestInit | undefined {
  if (!event) return init;
  const cancel = cancelSignalOf(event);
  const own =
    init && "signal" in init
      ? (init.signal ?? undefined)
      : sent instanceof HostRequest
        ? sent.signal
        : undefined;
  return withSignal(init, own ? AbortSignal.any([own, cancel]) : cancel);
}

/**
 * The signal workerd's Request holds (its `signal`, or its `thisSignal`) where it is not the host
 * Request's own: the one its init gave, or the one it took from the request it copies.
 */
const heldSignals = new WeakMap<Request, AbortSignal>();

/**
 * The signal workerd's `Request::getSignal()` gives for `req`, which a copy, a clone and a request
 * given `req` as its init take: an incoming request's own (ws/request-signal.ts; the signal a
 * Worker's flags make of a caller's call, core/closing-signal.ts, over the one the request was
 * sent with), or the one it holds, unless that is one that never aborts (`thisSignal`), which
 * none of them takes.
 */
function realSignalOf(req: Request): AbortSignal | undefined {
  const held = Object.getOwnPropertyDescriptor(req, "signal") ? req.signal : heldSignals.get(req);
  return held && !neverAborts(held) ? held : undefined;
}

/**
 * The signal a request made from `input` and `init` holds, as workerd's Request constructor takes
 * it: the init's, `null` dropping the input's; a Request given as the init replaces it with its
 * own `getSignal()`; else the input's `getSignal()`. None: the request's own, which never aborts.
 */
function heldSignalOf(
  input: RequestInfo | URL,
  init: RequestInit | null | undefined,
): AbortSignal | undefined {
  if (init !== null && typeof init === "object") {
    if (init instanceof HostRequest) return realSignalOf(init);
    const given = init.signal;
    if (given !== undefined) return given ?? undefined;
  }
  return input instanceof HostRequest ? realSignalOf(input) : undefined;
}

/**
 * The request Worker code sends with a stub's `fetch(input, init)` (a Durable Object's, a
 * service's) or its global `fetch()`: workerd's Request of the project's class (`Self`), read by
 * its flags, without a signal a subrequest does not take (ws/request-signal.ts), as workerd's
 * `fetch` drops it.
 */
export function subrequestOf(
  input: RequestInfo | URL,
  init?: RequestInit,
  Self: typeof WorkersRequest = WorkersRequest,
): WorkersRequest {
  const drop = signalFor(input, init, true) === null;
  const req = new Self(input, init);
  if (!drop) return req;
  // workerd clears the signal of the request itself (`clearSignalIfIgnoredForSubrequest`).
  const sent = new Self(req, { signal: null });
  if (manualResponses.has(req)) manualResponses.add(sent);
  return sent;
}

/**
 * workerd's `Request`: its headers are the text Worker code set (kept as UTF-8, as the host
 * holds bytes), and any host Request is one (`instanceof Request`). It reads its init by the
 * compatibility flags of its class (`policy`: the project's, `requestClassOf`): the methods it
 * takes, its `cache` modes and redirect modes. Beside the host's, it keeps workerd's redirect
 * mode, cache mode and `cf` (a copy of the one it was given, or its input's). A copy of an
 * incoming request (`new Request(request)`, `request.clone()`) takes its signal as Worker code
 * reads it, one a subrequest does not take included (ws/request-signal.ts), as workerd's copy
 * keeps it.
 */
export class WorkersRequest extends CellsRequest {
  /** The compatibility flags its constructor reads (`requestClassOf`): a new project's. */
  static readonly policy: RedirectPolicy = {};

  constructor(input: RequestInfo | URL, init?: RequestInit) {
    const policy = (new.target as typeof WorkersRequest | undefined)?.policy ?? {};
    const checked = hostRequestInit(init, policy);
    const { mode, rewinds, cache, cf, manual } = requestTraits(input, init, checked);
    // Copied before the host takes the input's body: a failed copy leaves the input usable.
    const cfCopy = cf && jsonCopy(cf);
    const credentialed = credentialedUrl(input);
    const held = heldSignalOf(input, init);
    // A copy of a request with a Worker stream, whose values it hands on (`handedOn`); a used or
    // locked one is refused as the host refuses it.
    const carries =
      input instanceof HostRequest &&
      checked.host?.body === undefined &&
      isWorkerStream(input.body) &&
      !input.bodyUsed &&
      !(input.body as ReadableStream).locked;
    const hostInit = carries
      ? { ...checked.host, body: handedOn(input.body as ReadableStream), duplex: "half" }
      : checked.host;
    const sentInit = withSignal(hostInit, signalFor(input, hostInit, false));
    super(
      credentialed !== undefined && !(input instanceof HostRequest)
        ? withoutCredentials(credentialed)
        : input,
      sentInit,
    );
    if (takesIgnoredSignal(input, checked.host)) ignoreForSubrequests(super.signal);
    // The host's signal follows the one given, which workerd's Request holds (workers-abort.ts).
    const given = (sentInit as { signal?: AbortSignal | null } | undefined)?.signal;
    const source = given !== undefined ? given : input instanceof HostRequest ? input.signal : null;
    if (source) followsSignal(super.signal, source);
    typedAsText(checked.text, super.headers);
    if (carries) markWorkerStream(super.body);
    // workerd's Request holds the signal given (statewalker/cellb.dev#610), else its own.
    if (held) heldSignals.set(this, held);
    else markNeverAborts(super.signal);
    if (mode !== hostRedirect.call(this)) redirectModes.set(this, mode);
    if (rewinds && this.body !== null) rewindable.add(this);
    if (cache !== undefined) cacheModes.set(this, cache);
    if (cfCopy !== undefined) cfs.set(this, cfCopy);
    if (credentialed !== undefined) credentialedUrls.set(this, credentialed);
    if (manual) manualResponses.add(this);
  }

  override get headers(): Headers {
    return presentHeaders(super.headers);
  }

  /** workerd's: with the credentials it was given (`http://user:pass@host/`). */
  override get url(): string {
    return credentialedUrls.get(this) ?? super.url;
  }

  /**
   * workerd's: the very signal it was given, or took from the request it copies; else its own,
   * which never aborts. Its listeners' exceptions are the Worker's (core/dispatch-exceptions.ts).
   */
  override get signal(): AbortSignal {
    return guardWorkerSignal(heldSignals.get(this) ?? super.signal);
  }

  /** workerd's: "follow", "manual" (an incoming request's), or "error". */
  override get redirect(): RequestRedirect {
    return redirectModeOf(this);
  }

  /**
   * workerd's: the cache mode the request was made with ("no-store", "no-cache", "reload"), else
   * none (`undefined`), an incoming request's too.
   */
  override get cache(): RequestCache {
    return cacheModes.get(this) as RequestCache;
  }

  /** workerd's: the request's `cf`, none unless it was made with one (or from a request that had one). */
  get cf(): object | undefined {
    return cfs.get(this);
  }

  override clone(): Request {
    const given = isWorkerStream(super.body);
    const copy = super.clone();
    // Both tee'd branches (this request's body is one now) hold the values Worker code gave.
    if (given) {
      markWorkerStream(super.body);
      markWorkerStream(copy.body);
    }
    // The copy is of the same class (the project's), as workerd's.
    Object.setPrototypeOf(copy, Object.getPrototypeOf(this));
    presentRequest(copy);
    const mode = redirectModes.get(this);
    if (mode !== undefined) redirectModes.set(copy, mode);
    if (rewindable.has(this)) rewindable.add(copy);
    const url = credentialedUrls.get(this);
    if (url !== undefined) credentialedUrls.set(copy, url);
    const cache = cacheModes.get(this);
    if (cache !== undefined) cacheModes.set(copy, cache);
    const cf = cfOf(this);
    if (cf !== undefined) cfs.set(copy, jsonCopy(cf));
    if (manualResponses.has(this)) manualResponses.add(copy);
    // workerd's clone keeps the guard of the headers it copies, and the signal it holds unless
    // that is one that never aborts (`getSignal()`).
    if (isImmutableHeaders(this.headers)) immutableHeaders(copy.headers);
    const real = realSignalOf(this);
    if (real) heldSignals.set(copy, real);
    else if (Object.getOwnPropertyDescriptor(this, "signal")) {
      // An incoming request's that workerd's clone does not take (no enable_request_signal): the
      // clone's own follows it, as it aborts when the runtime closes (ws/request-signal.ts).
      const own = this.signal;
      const follower = guardWorkerSignal(markNeverAborts(AbortSignal.any([own])));
      followsSignal(follower, own);
      if (ignoredForSubrequests(own)) ignoreForSubrequests(follower);
      heldSignals.set(copy, follower);
    } else markNeverAborts(copy.signal);
    return copy;
  }
}

/** workerd's `Request` under `fetch_redirect_error`: `redirect: "error"` is taken. */
export class RedirectErrorWorkersRequest extends WorkersRequest {
  static override readonly policy: RedirectPolicy = { redirectError: true };
}

type WorkersResponseInit = ResponseInit & { webSocket?: CfWebSocket | null; encodeBody?: string };

/**
 * Responses made with `encodeBody: "manual"`: their body is sent as it is, already encoded as
 * their `Content-Encoding` says (workerd's `BodyEncoding::MANUAL`).
 */
const manualBodies = new WeakSet<Response>();

/** Whether `res` is sent without encoding its body as its `Content-Encoding` says. */
export const encodesBodyManually = (res: Response): boolean => manualBodies.has(res);

/**
 * `res`, whose body holds bytes already encoded as its `Content-Encoding` says, as a Response
 * made with `encodeBody: "manual"`: an answer another realm made so, rebuilt on this side
 * (isolate/protocol.ts).
 */
export function withManualEncoding<R extends Response>(res: R): R {
  manualBodies.add(res);
  return res;
}

/**
 * A ResponseInit (or a Response, whose status, status text, headers and WebSocket workerd
 * copies) as the host's: the status text checked as workerd checks it, and with the headers as
 * the bytes the host holds. `text` is the status text the host's bytes cannot give back.
 */
function hostResponseInit(
  init: WorkersResponseInit | Response | null | undefined,
  pedantic: boolean,
): { init: WorkersResponseInit; text?: string; empty?: boolean; manual?: boolean; cf?: object } {
  if (init === undefined || init === null) return { init: {} };
  if (init instanceof HostResponse) {
    const text = statusTexts.get(init);
    const from = responseCfs.get(init);
    return {
      cf: from && jsonCopy(from),
      init: {
        status: init.status,
        statusText: statusBytesOf(init),
        headers: byteEntries(init.headers),
        webSocket: (init as { webSocket?: CfWebSocket | null }).webSocket ?? null,
      },
      text,
      empty: emptyStatusTexts.has(init),
      manual: manualBodies.has(init),
    };
  }
  // Its `cf` read with the dictionary, and copied before the status and its text are checked.
  const givenCf = cfMember((init as { cf?: unknown }).cf, "InitializerDict");
  const cf = givenCf && jsonCopy(givenCf);
  const given = init.statusText;
  const bytes = given === undefined ? undefined : utf8Bytes(checkStatusText(`${given}`, pedantic));
  const statusText = bytes === undefined ? undefined : hostReasonBytes(bytes);
  let manual = false;
  if (init.encodeBody !== undefined) {
    const encodeBody = `${init.encodeBody}`;
    if (encodeBody === "manual") manual = true;
    else if (encodeBody !== "automatic")
      throw new TypeError(`encodeBody: unexpected value: ${encodeBody}`);
  }
  return {
    init: {
      status: init.status,
      statusText,
      headers: init.headers === undefined ? undefined : textInitBytes(init.headers),
      webSocket: init.webSocket,
    },
    text: statusText === bytes ? undefined : utf8Text(bytes as string),
    empty: bytes === "",
    manual,
    cf,
  };
}

/**
 * workerd's `Response`: its status text and headers hold any text (a status text no control
 * character but a tab), kept as UTF-8, as the host holds bytes; `{ status: 101, webSocket }` as
 * CellsResponse takes it; its body read by the compatibility flags of its class (`policy`: the
 * project's, `responseClassOf`). Any host Response is one (`instanceof Response`).
 */
export class WorkersResponse extends CellsResponse {
  /** `pedantic_wpt`: a status text is the Fetch standard's reason phrase. */
  static readonly pedanticStatusText: boolean = false;
  /** The compatibility flags its constructor reads (`responseClassOf`): a new project's. */
  static readonly policy: RedirectPolicy = {};

  constructor(body?: BodyInit | null, init?: WorkersResponseInit | Response) {
    const Self = new.target as typeof WorkersResponse | undefined;
    // The body first: workerd reads its arguments in order.
    const taken = bodyValue(body, Self?.policy) as BodyInit | null | undefined;
    const host = hostResponseInit(init, Self?.pedanticStatusText === true);
    super(taken, host.init);
    typedAsText(taken, super.headers);
    if (host.text !== undefined) statusTexts.set(this, host.text);
    if (host.empty) emptyStatusTexts.add(this);
    if (host.manual) manualBodies.add(this);
    if (host.cf !== undefined) responseCfs.set(this, host.cf);
    // A browser's response keeps its headers as its own (CellsResponse): they present text too,
    // and hold a text's type.
    const own = Object.getOwnPropertyDescriptor(this, "headers");
    if (own?.value) {
      typedAsText(taken, own.value as Headers);
      presentHeaders(own.value as Headers);
    }
  }

  override get headers(): Headers {
    return presentHeaders(super.headers);
  }

  override get statusText(): string {
    return statusTextOf(this);
  }

  /** workerd's: the `cf` the response was made with (a copy), none unless it was made with one. */
  get cf(): object | undefined {
    return responseCfs.get(this);
  }

  override clone(): Response {
    if ((this as { webSocket?: unknown }).webSocket)
      throw new TypeError("Cannot clone a response to a WebSocket handshake.");
    const body = this.body;
    const copy = super.clone();
    // Both tee'd branches (this response's body is one now) hold what the body held.
    carryBodyLength(body, this.body);
    carryBodyLength(body, copy.body);
    if (isWorkerStream(body)) {
      markWorkerStream(this.body);
      markWorkerStream(copy.body);
    }
    Object.setPrototypeOf(copy, Object.getPrototypeOf(this));
    const text = statusTexts.get(this);
    if (text !== undefined) statusTexts.set(copy, text);
    if (emptyStatusTexts.has(this)) emptyStatusTexts.add(copy);
    if (manualBodies.has(this)) manualBodies.add(copy);
    const cf = responseCfs.get(this);
    if (cf !== undefined) responseCfs.set(copy, jsonCopy(cf));
    for (const k of ["headers", "cf", "url", "redirected"]) {
      const d = Object.getOwnPropertyDescriptor(this, k);
      if (!d) continue;
      if (k === "headers") d.value = presentHeaders(copyHostHeaders(d.value as Headers));
      Object.defineProperty(copy, k, d);
    }
    // workerd's clone keeps the guard of the headers it copies.
    if (isImmutableHeaders(this.headers)) immutableHeaders(copy.headers);
    return copy;
  }

  /**
   * workerd's `Response.json()`: the value as JSON (`"undefined"` for one without, unless
   * `pedantic_wpt`), its content type `application/json` unless the init's headers set one.
   */
  static override json(data: unknown, init?: WorkersResponseInit | Response): Response {
    // biome-ignore lint/complexity/noThisInStatic: the class called (PedanticWorkersResponse too)
    const Self = typeof this === "function" ? this : WorkersResponse;
    const json = JSON.stringify(data);
    if (json === undefined && Self.pedanticStatusText)
      throw new TypeError("Response.json() requires a value that can be serialized to JSON.");
    const from = init instanceof HostResponse ? init : undefined;
    const headers = new WorkersHeaders(from ? from.headers : (init?.headers ?? undefined));
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    const dict = from
      ? {
          status: from.status,
          // A status text only if the response has one: unset stays unset (workerd's Maybe).
          ...(hasStatusText(from) ? { statusText: statusTextOf(from) } : {}),
          webSocket: (from as { webSocket?: CfWebSocket | null }).webSocket ?? null,
          encodeBody: manualBodies.has(from) ? "manual" : "automatic",
          cf: responseCfs.get(from),
        }
      : init;
    return new Self(json ?? "undefined", { ...dict, headers });
  }

  /** workerd's `Response.redirect()`: its headers are immutable. */
  static override redirect(url: string | URL, status?: number): Response {
    // biome-ignore lint/complexity/noThisInStatic: the class called, and its parent's helper
    const res = presentResponse(super.redirect(url, status), this);
    immutableHeaders(res.headers);
    return res;
  }

  /**
   * workerd's `Response.error()`: its headers are immutable only under `pedantic_wpt` (the host's
   * always are: the response gets headers of its own, which Worker code may change).
   */
  static override error(): Response {
    // biome-ignore lint/complexity/noThisInStatic: the class called (PedanticWorkersResponse too)
    const Self = typeof this === "function" ? this : WorkersResponse;
    const res = presentResponse(super.error(), Self);
    if (Self.pedanticStatusText) immutableHeaders(res.headers);
    else
      Object.defineProperty(res, "headers", {
        value: presentHeaders(new HostHeaders()),
        configurable: true,
        enumerable: true,
      });
    return res;
  }
}

/** workerd's `Response` under `pedantic_wpt`. */
export class PedanticWorkersResponse extends WorkersResponse {
  static override readonly pedanticStatusText: boolean = true;
}

/** The flags of `policy` a body is read by, each as a new project's when not given. */
const bodyPolicy = (policy: RedirectPolicy = {}) => ({
  iterableBodies: policy.iterableBodies !== false,
  iterableOverride: policy.iterableOverride !== false,
});

/** The Response classes made for each `pedantic_wpt` and set of body flags (`responseClassOf`). */
const responseClasses = new Map<string, typeof WorkersResponse>([
  [JSON.stringify([false, bodyPolicy()]), WorkersResponse],
  [JSON.stringify([true, bodyPolicy()]), PedanticWorkersResponse],
]);

/**
 * The project's `Response` (the class of its global): workerd's, reading the project's flags: the
 * bodies it reads as iterables (`policy`: `fetch_iterable_type_support` and its override
 * adjustment) and its status texts (`pedantic`: `pedantic_wpt`). One class per set of flags, made
 * once.
 */
export function responseClassOf(policy?: RedirectPolicy, pedantic = false): typeof WorkersResponse {
  const flags = bodyPolicy(policy);
  const key = JSON.stringify([pedantic, flags]);
  let Self = responseClasses.get(key);
  if (!Self) {
    const Base = pedantic ? PedanticWorkersResponse : WorkersResponse;
    Self = class ProjectWorkersResponse extends Base {
      static override readonly policy: RedirectPolicy = flags;
    };
    responseClasses.set(key, Self);
  }
  return Self;
}

// A response the host made (a `fetch()` result) has no WebSocket of its own: null, as on workerd.
Object.defineProperty(WorkersResponse.prototype, "webSocket", {
  get: () => null,
  configurable: true,
});

// Reading a body that fails rejects with the stream's error, as workerd's does (a browser's
// `TypeError: Failed to fetch` otherwise).
bodyErrorsAsWorkerd(WorkersResponse.prototype);
bodyErrorsAsWorkerd(WorkersRequest.prototype);
// A body's Blob has the type workerd's has (blob_standard_mime_type), not the host's lower-cased
// one (statewalker/cellb.dev#591).
blobTypeAsWorkerd(WorkersResponse.prototype);
blobTypeAsWorkerd(WorkersRequest.prototype);

/**
 * `req` as workerd's Request to Worker code, without a copy: its prototype becomes
 * WorkersRequest's (an incoming request, one rebuilt from a port).
 */
export function presentRequest<R extends Request>(req: R): R {
  if (!inherits(req, WorkersRequest.prototype))
    Object.setPrototypeOf(req, WorkersRequest.prototype);
  const own = Object.getOwnPropertyDescriptor(req, "headers");
  if (own?.value) presentHeaders(own.value as Headers);
  return req;
}

/**
 * `res` as workerd's Response to Worker code, without a copy: its prototype becomes `Self`'s
 * (WorkersResponse by default). `received`: it came from a server, whose reason phrase workerd
 * reads as "" unless it is ASCII.
 */
export function presentResponse<R extends Response>(
  res: R,
  Self: unknown = WorkersResponse,
  received = false,
): R {
  const proto =
    typeof Self === "function" && inherits(Self.prototype, WorkersResponse.prototype)
      ? (Self.prototype as object)
      : WorkersResponse.prototype;
  if (!inherits(res, WorkersResponse.prototype)) {
    if (received && nonAscii(hostStatusText.call(res))) statusTexts.set(res, "");
    Object.setPrototypeOf(res, proto);
  }
  const own = Object.getOwnPropertyDescriptor(res, "headers");
  if (own?.value) presentHeaders(own.value as Headers);
  if (received) {
    // A server's status line set its status text, an empty one too; its headers are immutable,
    // as workerd's `fetch()` gives them.
    if (statusTextOf(res) === "") emptyStatusTexts.add(res);
    immutableHeaders(res.headers);
  }
  return res;
}

/**
 * `res` as Worker code reads an answer a Worker sent from another realm (an isolate's, over a
 * port): presented as workerd's, without a copy. It left with its reason phrase (`sentResponse`),
 * so an empty one was set to "".
 */
export function presentSentResponse<R extends Response>(res: R): R {
  presentResponse(res);
  if (statusTextOf(res) === "" && !handsOver(res)) emptyStatusTexts.add(res);
  return res;
}

/**
 * `req` as a Worker receives it (an incoming request, a Durable Object's or an entrypoint's
 * `fetch()`): workerd's Request, whose headers Worker code cannot change (a copy, `new
 * Request(req)`, can), and whose redirect mode is "manual" (`incomingRequest`).
 */
export function receivedRequest<R extends Request>(req: R): R {
  incomingRequest(presentRequest(req));
  immutableHeaders(req.headers);
  return req;
}

/** Whether `h` is a Headers whose values Worker code sees as text, holding one that is not ASCII. */
const textBeyondAscii = (h: Headers): boolean => presentsText(h) && holdsNonAscii(h);

/**
 * `res` as the host holds it, for a transport or the host's own code: the response itself unless
 * Worker code gave it text beyond ASCII (in its status text or a header), else a host Response
 * with the bytes (UTF-8, as workerd sends them), its body and WebSocket moved to it.
 */
export function hostResponse(res: Response): Response {
  const presented = inherits(res, WorkersResponse.prototype);
  if (
    !statusTexts.has(res) &&
    !(presented && nonAscii(hostStatusText.call(res))) &&
    !textBeyondAscii(res.headers) &&
    !isWorkerStream(res.body)
  )
    return res;
  return hostCopy(res, statusBytesOf(res));
}

/**
 * A host Response with `res`'s status, headers (bytes), body, WebSocket, `cf` and URL; `res`
 * itself if its body cannot move (its sender locked or read it).
 */
function hostCopy(res: Response, statusText: string): Response {
  if (res.bodyUsed || res.body?.locked) return res;
  const webSocket = (res as { webSocket?: CfWebSocket | null }).webSocket ?? null;
  const out = new CellsResponse(webSocket ? null : sentValues(res.body), {
    status: res.status,
    statusText,
    headers: copyHostHeaders(res.headers),
    webSocket,
  });
  for (const k of ["cf", "url"]) {
    const d = Object.getOwnPropertyDescriptor(res, k);
    if (d) Object.defineProperty(out, k, d);
  }
  if (res.url && !Object.hasOwn(out, "url"))
    Object.defineProperty(out, "url", { value: res.url, enumerable: true });
  if (statusText === "" && emptyStatusTexts.has(res)) emptyStatusTexts.add(out);
  // Sent as it is, as the Worker made it (`encodeBody: "manual"`).
  if (manualBodies.has(res)) manualBodies.add(out);
  return out;
}

/** Whether `res` hands over a WebSocket, or is `Response.error()`'s: neither is sent as a copy. */
const handsOver = (res: Response): boolean =>
  !!(res as { webSocket?: unknown }).webSocket || res.type === "error";

/**
 * `res` as it leaves a Worker for its client (workerd's `Response::send`): the host's bytes
 * (`hostResponse`), its status text the reason phrase of the status line: the one Worker code
 * set, else workerd's default for the status (`404 Not Found`, `299 Successful`). One set to ""
 * stays "" (`wireReason` tells a server so).
 */
export function sentResponse(res: Response): Response {
  const out = hostResponse(res);
  if (handsOver(res) || hasStatusText(res)) return out;
  const reason = defaultStatusText(res.status);
  return reason === "" ? out : hostCopy(out, reason);
}

/**
 * The reason phrase a server writes in `res`'s status line, as bytes (Node writes one character
 * per byte): its status text, else workerd's default for the status, unless it was set to "".
 */
export function wireReason(res: Response): string {
  const bytes = hostStatusText.call(res);
  if (bytes !== "" && /^[\t\x20-\x7e\x80-\xff]*$/.test(bytes)) return bytes;
  return emptyStatusTexts.has(res) ? "" : defaultStatusText(res.status);
}

/**
 * The header names kj's HttpHeaders index (its own, capnp's `CommonHeaderName`, workerd's
 * `HeaderIdBundle`): an empty value of one reads as none, so it does not cross a Fetcher, while
 * any other header crosses with an empty value (statewalker/cellb.dev#532's follow-ups).
 */
const INDEXED_HEADERS = new Set([
  "accept",
  "accept-charset",
  "accept-encoding",
  "accept-language",
  "accept-ranges",
  "access-control-allow-origin",
  "age",
  "allow",
  "authorization",
  "cache-control",
  "cf-cache-namespace",
  "cf-cache-status",
  "cf-kv-metadata",
  "cf-queues-error-cause",
  "cf-queues-error-code",
  "cf-r2-error",
  "cf-r2-metadata-size",
  "cf-r2-request",
  "cf-ray",
  "connection",
  "content-disposition",
  "content-encoding",
  "content-language",
  "content-length",
  "content-location",
  "content-range",
  "content-type",
  "cookie",
  "date",
  "etag",
  "expect",
  "expires",
  "from",
  "host",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "if-unmodified-since",
  "keep-alive",
  "last-modified",
  "link",
  "location",
  "max-forwards",
  "origin",
  "pragma",
  "proxy-authenticate",
  "proxy-authorization",
  "range",
  "referer",
  "refresh",
  "retry-after",
  "sec-websocket-accept",
  "sec-websocket-extensions",
  "sec-websocket-key",
  "sec-websocket-protocol",
  "sec-websocket-version",
  "server",
  "set-cookie",
  "strict-transport-security",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "user-agent",
  "vary",
  "via",
  "www-authenticate",
]);

/** Whether a header crosses a Fetcher: not an empty value of an indexed name (kj's HttpHeaders). */
const crosses = ([name, value]: [string, string]): boolean =>
  value !== "" || !INDEXED_HEADERS.has(name);

/** `h`'s bytes as they cross a Fetcher, in a host Headers: no empty value of an indexed name. */
function crossingHeaders(h: Headers): Headers {
  const entries = byteEntries(h);
  return entries.every(crosses)
    ? copyHostHeaders(h)
    : new HostHeaders(entries.filter(crosses) as [string, string][]);
}

/**
 * The length of a stream body where workerd knows it (`tryGetLength`: a body made of bytes, text
 * or a Blob, an answer received with a length; body-length.ts), else null.
 */
function knownStreamLength(body: ReadableStream | null): number | null {
  const length = body ? bodyLength(body) : undefined;
  return length !== undefined && length >= 0 ? length : null;
}

/**
 * `req` as a Fetcher sends it, its headers `headers` (bytes) as they cross (`crossingHeaders`) and
 * its body framed as kj frames it: `content-length` for a body of `length` bytes (none with no
 * body), `transfer-encoding: chunked` for one of unknown length (null), unless it gives either. They
 * are its own `headers` (as `withHeaders` sets them), which a browser keeps; `req` is the sent one.
 */
function framedRequest<R extends Request>(req: R, headers: Headers, length: number | null): R {
  const entries = byteEntries(headers).filter(crosses);
  const sent = new HostHeaders(entries as [string, string][]);
  if (req.body !== null && !sent.has("content-length") && !sent.has("transfer-encoding")) {
    if (length === null) sent.set("transfer-encoding", "chunked");
    else sent.set("content-length", String(length));
  }
  const current = req.headers;
  const same = (a: [string, string][], b: [string, string][]) =>
    a.length === b.length && a.every(([k, v], i) => k === b[i][0] && v === b[i][1]);
  if (same(byteEntries(current), byteEntries(sent))) return req;
  if (presentsText(current)) presentHeaders(sent);
  Object.defineProperty(req, "headers", { value: sent, configurable: true, enumerable: true });
  return req;
}

/**
 * The signal of one call a Fetcher makes, which the far side reads on the request it receives
 * (and makes its own, core/closing-signal.ts's `calledRequest`): it aborts with the caller's
 * reason once the caller's `signal` aborts before the call is `over` (its answer came and the far
 * side is done with it, or it failed), as workerd cancels the far side's request when the caller
 * gives up on the call. It is made the first time the far side reads it.
 */
function callSignal(caller: AbortSignal): { readonly signal: AbortSignal; over(): void } {
  let controller: AbortController | undefined;
  let done = false;
  const abort = () => controller?.abort(caller.reason);
  return {
    get signal(): AbortSignal {
      if (!controller) {
        controller = new AbortController();
        if (done) return controller.signal;
        if (caller.aborted) abort();
        else caller.addEventListener("abort", abort, { once: true });
      }
      return controller.signal;
    },
    over() {
      if (done) return;
      done = true;
      caller.removeEventListener("abort", abort);
    },
  };
}

/**
 * `body` as a Fetcher's answer gives it to a caller whose request had `signal`: once the signal
 * aborts, a read fails as workerd's does (`tunneledAbort`) and `body` is cancelled; a body read to
 * its end before is not touched. `over`: called once the body was read to its end, failed or was
 * cancelled. A byte stream, as the host's and workerd's bodies are (BYOB
 * readers work); chunks are copied, since enqueueing into one detaches their buffers. It holds
 * what `body` holds: its length, where known (body-length.ts).
 */
function abortableBody(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  over?: () => void,
): ReadableStream<Uint8Array> {
  const source = body.getReader();
  let onAbort = (): void => {};
  const settle = () => {
    signal.removeEventListener("abort", onAbort);
    over?.();
  };
  const out = new ReadableStream({
    type: "bytes",
    start(c) {
      onAbort = () => {
        const reason = tunneledAbort(signal);
        try {
          c.error(reason);
        } catch {}
        void source.cancel(reason).catch(() => {});
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    },
    async pull(c) {
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await source.read();
        } catch (e) {
          settle();
          if (!signal.aborted) c.error(e);
          return;
        }
        if (signal.aborted) return;
        if (chunk.done) {
          settle();
          c.close();
          c.byobRequest?.respond(0);
          return;
        }
        const view = chunk.value as ArrayBufferView;
        if (!view.byteLength) continue; // a byte stream takes no empty chunk
        c.enqueue(new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice());
        return;
      }
    },
    cancel(reason) {
      settle();
      return source.cancel(reason);
    },
  }) as ReadableStream<Uint8Array>;
  carryBodyLength(body, out);
  return out;
}

/**
 * A body as workerd sends it (a Fetcher's answer, one that leaves the Worker): a stream Worker
 * code gave as its values' bytes, failing where workerd's pump fails (`sentBody`), holding what it
 * held; any other body as it is.
 */
function sentValues(
  body: ReadableStream | null,
  onFailure: "error" | "end" = "error",
): ReadableStream | null {
  if (!body || !isWorkerStream(body)) return body;
  const out = sentBody(body, onFailure);
  carryBodyLength(body, out);
  return out;
}

/** The answers of Fetchers (`fetchThrough`): a URL and a redirect of their own, as workerd's. */
const fetcherAnswers = new WeakSet<Response>();

/** Whether `res` is a Fetcher's answer, whose `url` and `redirected` it carries as it crosses. */
export const isFetcherAnswer = (res: Response): boolean => fetcherAnswers.has(res);

/** Cancels the body of an answer nobody reads. */
const dropAnswer = (res: Response): void => {
  res.body?.cancel().catch(() => {});
};

/**
 * `answer` as workerd's Fetcher waits for it under the request's signal (`maybeCancelWrap`): once
 * the signal aborts, the wait fails as workerd's does (`tunneledAbort`), and an answer coming
 * after is discarded.
 */
function whileWaiting(
  answer: Promise<Response>,
  signal: AbortSignal | undefined,
): Promise<Response> {
  if (!signal) return answer;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(tunneledAbort(signal));
      answer.then(dropAnswer, () => {});
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    answer.then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** `url` without its fragment, as a response's `url` gives it. */
const withoutFragment = (url: string): string => {
  const hash = url.indexOf("#");
  return hash < 0 ? url : url.slice(0, hash);
};

/**
 * `res` as the caller on the far side of a Worker boundary gets it (a service binding,
 * `ctx.exports`, a Durable Object's stub, the Worker Loader, the assets binding): workerd sends it
 * (`Response::send`) and the caller reads a new one (`makeHttpResponse`). Its status text is the
 * reason phrase it was sent with (`reasonPhrase`), its URL the request's (`url`, without a
 * fragment), `redirected` whether the caller's fetch followed a redirect to it, it has no `cf`,
 * and its headers are immutable to Worker code, without the empty values kj does not keep
 * (`crossingHeaders`). Its body moves to it, unless it answers a HEAD request (`method`), and
 * reading it fails once the caller's `signal` aborts (`abortableBody`); a WebSocket handshake is
 * handed over as it is. `call`: whether the caller asked for the body as it is sent
 * (`asSent`, `encodeResponseBody: "manual"`), and what is told once the call is over (`over`):
 * at once for an answer without a body, or with a body the far side does not write itself (bytes,
 * another answer's: `proxiedBody`), else once its body was read, failed or was cancelled.
 */
export function crossedResponse(
  res: Response,
  url?: string,
  redirected = false,
  method?: string,
  signal?: AbortSignal,
  call: { asSent?: boolean; over?: () => void } = {},
): Response {
  const { asSent = false, over } = call;
  // The far side's handler is done once its answer came, unless it streams the body itself.
  if (proxiedBody(res.body)) over?.();
  // A body from elsewhere, which workerd's server writes once the caller's handler is done.
  noteProxiedBody(res.body);
  if (handsOver(res)) {
    over?.();
    return presentResponse(res);
  }
  const text = reasonPhrase(res);
  if (res.bodyUsed || res.body?.locked) {
    over?.();
    return crossedInPlace(res, text, url, redirected);
  }
  const bytes = utf8Bytes(text);
  const statusText = hostReasonBytes(bytes);
  // The answer to a HEAD request has no body (workerd's makeHttpResponse): the sender's is read
  // to its end and dropped, as workerd's server discards it.
  const head = method?.toUpperCase() === "HEAD" && res.body !== null;
  if (head) discard(res.body as ReadableStream);
  // A body in a coding workerd knows (`Content-Encoding: gzip` or `br`) goes as the far side sends
  // it: its bytes if it was made with `encodeBody: "manual"`, or if it is a body read decoded whose
  // bytes came in that coding (`encodedSourceOf`), else compressed. The caller reads it decoded, as
  // workerd's makeHttpResponse reads what the other side sent, and a server sends the bytes on as
  // they came (body-codings.ts; statewalker/cellb.dev#574); a caller that asked for it as it is
  // sent (`encodeResponseBody: "manual"`) reads those bytes, and its answer is sent on as it is
  // (statewalker/cellb.dev#608).
  const given = head ? null : res.body;
  const coding = given ? bodyCodingOf(hostGet(res.headers, "content-encoding")) : undefined;
  const manual = manualBodies.has(res);
  const recodes = given !== null && coding !== undefined && asSent === true && !manual;
  const source = recodes ? encodedSourceOf(given, coding) : undefined;
  const sent = source ?? sentValues(given);
  const onWire = sent && recodes && !source ? encodedStream(sent, coding) : sent;
  if (!onWire) over?.();
  const body = onWire && signal ? abortableBody(onWire, signal, over) : onWire;
  const received = body && coding && manual && !asSent ? decodedOnRead(body, coding) : body;
  const out = new CellsResponse(received, {
    status: res.status,
    statusText,
    headers: crossingHeaders(res.headers),
  });
  noteProxiedBody(out.body);
  if (asSent) manualBodies.add(out);
  if (statusText !== bytes) statusTexts.set(out, text);
  if (text === "") emptyStatusTexts.add(out);
  if (url !== undefined)
    Object.defineProperty(out, "url", {
      value: withoutFragment(url),
      enumerable: true,
      configurable: true,
    });
  if (redirected)
    Object.defineProperty(out, "redirected", { value: true, enumerable: true, configurable: true });
  presentResponse(out);
  immutableHeaders(out.headers);
  return out;
}

/** Reads `body` to its end, or its failure, for nobody. */
function discard(body: ReadableStream): void {
  const reader = body.getReader();
  const next = (): Promise<void> =>
    reader.read().then(
      ({ done }) => (done ? undefined : next()),
      () => undefined,
    );
  void next();
}

/**
 * `crossedResponse` for a response whose body cannot move to a copy (its sender locked or read
 * it): the response itself, presented as the copy would be.
 */
function crossedInPlace(res: Response, text: string, url?: string, redirected = false): Response {
  withStatusText(presentResponse(res), text);
  if (url !== undefined)
    Object.defineProperty(res, "url", {
      value: withoutFragment(url),
      enumerable: true,
      configurable: true,
    });
  if (redirected || res.redirected)
    Object.defineProperty(res, "redirected", {
      value: redirected,
      enumerable: true,
      configurable: true,
    });
  if (Object.getOwnPropertyDescriptor(res, "cf")?.configurable) delete (res as { cf?: unknown }).cf;
  responseCfs.delete(res);
  Object.defineProperty(res, "headers", {
    value: immutableHeaders(presentHeaders(copyHostHeaders(res.headers))),
    enumerable: true,
    configurable: true,
  });
  return res;
}

/**
 * A Request or Response as an RPC call or its result carries it (workerd serializes them, and
 * the far side builds new ones): itself, unless Worker code could not change its headers there or
 * it has a URL a new one would not have; then a copy, its body moved to it, whose headers Worker
 * code may change.
 */
export function rpcCopy<T extends Request | Response>(v: T): T {
  if (v instanceof HostRequest) {
    if (!isImmutableHeaders(v.headers)) return v;
    const copy: Request = new WorkersRequest(v);
    const cf = Object.getOwnPropertyDescriptor(v, "cf");
    if (cf) Object.defineProperty(copy, "cf", cf);
    return copy as T;
  }
  const res = v as Response;
  if (handsOver(res) || (!isImmutableHeaders(res.headers) && res.url === "")) return v;
  const copy: Response = new WorkersResponse(res.body, res);
  const cf = Object.getOwnPropertyDescriptor(res, "cf");
  if (cf) Object.defineProperty(copy, "cf", cf);
  return copy as T;
}

/**
 * `req` as the host holds it, for a transport: the request itself unless its headers present
 * text beyond ASCII, else a host Request with their bytes, its body moved to it, and the cache
 * mode and `cf` workerd's Request keeps (a Fetcher reads them).
 */
export function hostRequest(req: Request): Request {
  const headers = req.headers;
  if (!textBeyondAscii(headers)) return req;
  // A Worker stream's values handed on as they are (`handedOn`).
  const given = isWorkerStream(req.body) && !req.bodyUsed && !(req.body as ReadableStream).locked;
  const out = new CellsRequest(req, {
    headers: copyHostHeaders(headers),
    ...(given && { body: handedOn(req.body as ReadableStream), duplex: "half" }),
  } as RequestInit);
  for (const k of ["cf", "signal"]) {
    const d = Object.getOwnPropertyDescriptor(req, k);
    if (d) Object.defineProperty(out, k, d);
  }
  const cache = cacheModes.get(req);
  if (cache !== undefined) cacheModes.set(out, cache);
  const cf = cfs.get(req);
  if (cf !== undefined) cfs.set(out, cf);
  return out;
}

/**
 * Worker code's `fetch()` on a Fetcher answered in this process (the assets binding): each request
 * as the host's bytes, its redirects followed as workerd's Fetcher follows them (`fetchThrough`).
 */
export function crossingFetch(
  base: (req: Request) => Promise<Response>,
  policy?: RedirectPolicy,
): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) =>
    fetchThrough(input, init, (req) => base(hostRequest(req)), policy)) as typeof fetch;
}

/**
 * On a Fetcher (a service binding's stub, `ctx.exports`' entrypoints, a Durable Object stub): its
 * `fetch` as a caller holding other compatibility flags calls it, `fetcher[FETCH_UNDER](policy)`.
 * workerd's Fetcher builds the request and follows its redirects in the isolate that calls it, so
 * code a Worker Loader loads reads its own date and flags when it calls a Fetcher its loader gave
 * it (statewalker/cellb.dev#609): through its isolate's port (isolate/protocol.ts), or, loaded
 * into its loader's realm, through `fetcherUnder`.
 */
export const FETCH_UNDER: unique symbol = Symbol.for("cellb.fetchUnder") as never;

/** What a Fetcher answers for `FETCH_UNDER` (no policy: a new project's). */
export type FetchUnder = (policy?: RedirectPolicy) => typeof fetch;

/**
 * `value` as code holding `policy` reads it: a Fetcher whose `fetch` reads that policy, its other
 * members its own; anything else as it is.
 */
export function fetcherUnder(value: unknown, policy: RedirectPolicy): unknown {
  const under = (value as Record<symbol, unknown> | null | undefined)?.[FETCH_UNDER];
  if (typeof under !== "function") return value;
  const fetch = (under as FetchUnder)(policy);
  return new Proxy(value as object, {
    get: (target, prop, receiver) =>
      prop === "fetch" ? fetch : Reflect.get(target, prop, receiver),
  });
}

/**
 * The compatibility flags workerd's Request and its Fetchers read: how a redirect is followed, and
 * what a request takes and sends (statewalker/cellb.dev#274). Each defaults to a new project's.
 */
export interface RedirectPolicy {
  /** `fetch_redirect_error`: `redirect: "error"` is taken, and refuses every redirect status. */
  readonly redirectError?: boolean;
  /**
   * `strip_authorization_on_cross_origin_redirect` (on from compatibility date 2025-09-01): a
   * redirect to another origin drops `Authorization`. Default: on.
   */
  readonly stripAuthorization?: boolean;
  /**
   * `upper_case_all_http_methods` (on from 2024-10-14): every method kj knows is taken in any
   * case, upper-cased (`patch`); else only the Fetch standard's six are. Default: on.
   */
  readonly upperCaseMethods?: boolean;
  /** `cache_option_enabled` (on from 2024-11-11): a request takes `cache`. Default: on. */
  readonly cacheOption?: boolean;
  /**
   * `cache_no_cache_enabled` (implied by `cache_option_enabled` from 2025-08-07): it takes
   * `cache: "no-cache"`. Default: on.
   */
  readonly cacheNoCache?: boolean;
  /** `cache_reload_enabled` (experimental): it takes `cache: "reload"`. Default: off. */
  readonly cacheReload?: boolean;
  /**
   * `cache_option_preserves_cache_control` (on from 2026-11-17): a cache mode leaves the `cf` a
   * Fetcher sends without `cacheControl`; else "no-store" and "no-cache" set it. Default: on.
   */
  readonly cacheControlPreserved?: boolean;
  /**
   * `fetch_iterable_type_support` (on from 2026-02-19): a body may be an iterable or an async
   * iterable, read as a stream of its values; else such an object is its text. Default: on.
   */
  readonly iterableBodies?: boolean;
  /**
   * `fetch_iterable_type_support_override_adjustment` (implied by `fetch_iterable_type_support`
   * from 2026-01-15): an iterable that is not an Array, with its own `toString` or
   * `Symbol.toPrimitive`, is its text, unless it is async iterable. Default: on.
   */
  readonly iterableOverride?: boolean;
}

/**
 * A project's `RedirectPolicy`, as workerd reads its compatibility date and flags:
 * `fetch_redirect_error` (on from 2026-12-22, `no_fetch_redirect_error` turns it off) and
 * `strip_authorization_on_cross_origin_redirect` (on from 2025-09-01,
 * `retain_authorization_on_cross_origin_redirect` turns it off).
 */
export function redirectPolicyOf(
  compatibilityDate = "",
  flags: readonly string[] = [],
): RedirectPolicy {
  const on = (enable: string, disable: string, date: string) =>
    !flags.includes(disable) && (flags.includes(enable) || compatibilityDate >= date);
  return {
    redirectError: on("fetch_redirect_error", "no_fetch_redirect_error", "2026-12-22"),
    stripAuthorization: on(
      "strip_authorization_on_cross_origin_redirect",
      "retain_authorization_on_cross_origin_redirect",
      "2025-09-01",
    ),
  };
}

/** The flags of `policy` a Request's constructor reads, each as a new project's when not given. */
const constructorPolicy = (policy: RedirectPolicy = {}) => ({
  redirectError: policy.redirectError === true,
  upperCaseMethods: policy.upperCaseMethods !== false,
  cacheOption: policy.cacheOption !== false,
  cacheNoCache: policy.cacheNoCache !== false,
  cacheReload: policy.cacheReload === true,
  ...bodyPolicy(policy),
});

/** The Request classes made for each set of the constructor's flags (`requestClassOf`). */
const requestClasses = new Map<string, typeof WorkersRequest>([
  [JSON.stringify(constructorPolicy()), WorkersRequest],
  [JSON.stringify(constructorPolicy({ redirectError: true })), RedirectErrorWorkersRequest],
]);

/**
 * `Self` as workerd's Request without `cache_option_enabled`, which declares no `cache`: its
 * prototype hides the getter (WorkersRequest's and the host's), so `"cache" in request` is false.
 * The prototype it reads through stands for WorkersRequest's, which stays its prototype.
 */
function withoutCache(Self: typeof WorkersRequest): void {
  const hidden = new Proxy(WorkersRequest.prototype, {
    has: (target, key) => key !== "cache" && Reflect.has(target, key),
    get: (target, key, receiver) =>
      key === "cache" ? undefined : Reflect.get(target, key, receiver),
    getPrototypeOf: (target) => target,
  });
  Object.setPrototypeOf(Self.prototype, hidden);
}

/**
 * The project's `Request` (the class of its global, its Fetchers' and its `fetch()`'s requests):
 * workerd's, reading the project's flags (`policy`): its methods (`upper_case_all_http_methods`),
 * `cache` modes (`cache_option_enabled`, `cache_no_cache_enabled`, `cache_reload_enabled`) and
 * `redirect: "error"` (`fetch_redirect_error`). One class per set of flags, made once.
 */
export function requestClassOf(policy?: RedirectPolicy): typeof WorkersRequest {
  const flags = constructorPolicy(policy);
  const key = JSON.stringify(flags);
  let Self = requestClasses.get(key);
  if (!Self) {
    Self = class ProjectWorkersRequest extends WorkersRequest {
      static override readonly policy: RedirectPolicy = flags;
    };
    if (!flags.cacheOption) withoutCache(Self);
    requestClasses.set(key, Self);
  }
  return Self;
}

/** The statuses a Fetcher follows (workerd's `isRedirectStatusCode`), and how many times. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** workerd's refusal of a redirect answered to a request whose redirect mode is "error". */
const REDIRECT_REFUSED = 'Received a redirect response with redirect mode set to "error".';
const MAX_REDIRECT_COUNT = 20;

const ONE_TIME_BODY =
  "A request with a one-time-use body (it was initialized from a stream, not a buffer) encountered a redirect requiring the body to be retransmitted. To avoid this error in the future, construct this request from a buffer-like body initializer.";

/**
 * Reads `body` to its end (workerd pumps a redirect's body to a null stream before it follows);
 * `signal` aborting cancels it, and the drain fails as workerd's (`tunneledAbort`).
 */
async function drain(
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (body && !body.locked) {
    const reader = body.getReader();
    const onAbort = () => void reader.cancel().catch(() => {});
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (!signal?.aborted && !(await reader.read()).done);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      reader.releaseLock();
    }
  }
  if (signal?.aborted) throw tunneledAbort(signal);
}

/** The URL standard's special schemes, whose hosts are domains or addresses. */
const SPECIAL_SCHEMES = new Set(["http:", "https:", "ws:", "wss:", "ftp:", "file:"]);

/**
 * The URL a redirect leads to, `null` if workerd cannot follow it: `location` resolved against
 * `base` as a WHATWG URL (`fetch_standard_url`), which workerd then reads as an absolute URL with
 * an authority (`scheme://`): `mailto:`, `data:`, `about:blank` are refused. A special scheme's
 * host never holds a `%` (a forbidden domain code point): Chromium's parser takes a space in one
 * (`http://ex ample/`, as `ex%20ample`), which the standard and workerd refuse.
 */
function redirectTarget(location: string, base: string): URL | null {
  let next: URL;
  try {
    next = new URL(location, base);
  } catch {
    return null;
  }
  if (SPECIAL_SCHEMES.has(next.protocol) && next.hostname.includes("%")) return null;
  return next.href.startsWith(`${next.protocol}//`) ? next : null;
}

/** What a Fetcher sends for `url`: no credentials, no fragment (kj's `HTTP_PROXY_REQUEST`). */
function sentUrl(url: string): string {
  const u = new URL(url);
  if (!u.username && !u.password && !u.hash && !url.endsWith("#")) return url;
  u.username = "";
  u.password = "";
  u.hash = "";
  return u.href;
}

/** `req` with the request's `cf` (not part of the Fetch standard), as the far side reads it. */
function withCf(req: Request, cf: unknown): Request {
  if (cf !== undefined) Object.defineProperty(req, "cf", { value: cf, enumerable: true });
  return req;
}

/**
 * Adds the headers workerd sends for a request of cache mode `mode` (`prepareFetchRequest`):
 * `Cache-Control` and `Pragma` "no-cache", each unless the request has its own. Through the
 * host's methods: Worker code's guard of the headers does not apply.
 */
function addCacheHeaders(headers: Headers, mode: RequestCache | undefined): void {
  if (mode === undefined) return;
  for (const name of ["cache-control", "pragma"])
    if (!hostHas.call(headers, name)) hostSet.call(headers, name, "no-cache");
}

/**
 * The `cf` workerd sends with `req` (`Request::serializeCfBlobJson`), as JSON, none for a request
 * without `cf` or cache mode. A cache mode adds what it means to a copy: "no-store" `cacheTtl` -1
 * (refusing another one) and `cacheLevel` "bypass", "reload" `cacheLevel` "bypass", "no-cache"
 * `cacheForceRevalidate`; and, without `cache_option_preserves_cache_control`, `cacheControl`
 * "no-store" or "no-cache" unless the `cf` has one. Without a cache mode, a `cacheTtl` without
 * `cacheControl` gives one: "no-store" for -1, `max-age=<ttl>` for an integer.
 */
function cfBlobOf(
  cf: object | undefined,
  mode: RequestCache | undefined,
  policy: RedirectPolicy,
): string | undefined {
  const given = cf as Record<string, unknown> | undefined;
  if (mode === undefined && !(given && !("cacheControl" in given) && given.cacheTtl !== undefined))
    return given && JSON.stringify(given);
  const out = (given ? jsonCopy(given) : {}) as Record<string, unknown>;
  if (mode === "no-store") {
    if (!("cacheTtl" in out)) out.cacheTtl = -1;
    else if (out.cacheTtl !== -1)
      throw new TypeError(
        `CacheTtl: ${String(out.cacheTtl)}, is not compatible with cache: no-store header.`,
      );
  }
  if (mode === "no-store" || mode === "reload") out.cacheLevel = "bypass";
  if (mode === "no-cache") out.cacheForceRevalidate = true;
  if (!("cacheControl" in out)) {
    if (mode !== undefined) {
      if (policy.cacheControlPreserved === false && mode !== "reload") out.cacheControl = mode;
    } else if ("cacheTtl" in out) {
      const ttl = out.cacheTtl;
      if (ttl === -1) out.cacheControl = "no-store";
      else if (typeof ttl === "number" && (ttl | 0) === ttl && !Object.is(ttl, -0))
        out.cacheControl = `max-age=${ttl}`;
    }
  }
  return JSON.stringify(out);
}

/**
 * `req` as a Fetcher's far side reads it: an incoming request (`incomingRequest`), with the
 * headers its cache mode adds (`mode`), and the `cf` it is sent with (`blob`, parsed and frozen,
 * as workerd parses it), no cache mode or `cf` of its own.
 */
function farRequest(
  req: Request,
  mode: RequestCache | undefined,
  blob: string | undefined,
): Request {
  addCacheHeaders(req.headers, mode);
  cacheModes.delete(req);
  cfs.delete(req);
  return withCf(
    incomingRequest(req),
    blob === undefined ? undefined : deepFreeze(JSON.parse(blob)),
  );
}

/**
 * Worker code's `fetch()` through a Fetcher (`ctx.exports`, a service binding, a Durable Object's
 * stub, the assets binding, a container's port, the Worker Loader's entrypoints): workerd's
 * `fetchImplNoOutputLock` over `send`, which delivers one request to the far side. The request is
 * workerd's Request of the project's class, with the `cf` and headers its cache mode makes
 * (`farRequest`), sent as the far side reads an incoming one (without its credentials and
 * fragment, redirect mode "manual", the headers kj keeps, its body framed: `framedRequest`), and
 * the answer is the caller's (`crossedResponse`). A redirect the far side
 * answers (301, 302, 303, 307, 308 with a Location) is followed through the same Fetcher, as the
 * request's mode asks (statewalker/cellb.dev#532): "manual" hands it back, "error" refuses it,
 * "follow" drains its body and sends the request again to the Location, resolved against the last
 * URL, at most 20 times; a 303 (or a 301 or 302 after a POST) turns it into a GET without a body,
 * any other one sends its body again, which a stream cannot be; a redirect to another origin drops
 * `Authorization`. The answer's `url` is the last URL, `redirected` whether one was followed.
 * The request's signal, aborted before the call, rejects it with its reason; aborting later fails
 * the wait, a redirect's drain and reading the answer's body as workerd's (`tunneledAbort`).
 */
export async function fetchThrough(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  send: (req: Request) => Promise<Response>,
  policy: RedirectPolicy = {},
): Promise<Response> {
  // A stateless event's call goes with its event (core/event-work.ts, statewalker/cellb.dev#547):
  // when the event is torn down, the far side sees its client go away, and the call never
  // settles; once it is, nothing is sent.
  const event = currentEvent();
  if (event?.down) return never<Response>();
  const cancel = event && cancelSignalOf(event);
  const Self = requestClassOf(policy);
  // The first request is a subrequest: a signal a subrequest does not take stays behind
  // (ws/request-signal.ts).
  let req: Request = subrequestOf(input as RequestInfo, init, Self);
  // `encodeResponseBody: "manual"`: the answer's bytes as the far side sends them.
  const asSent = manualResponses.has(req);
  // workerd checks it before the call: aborted, the call rejects with its very reason.
  const signal: AbortSignal | undefined = req.signal;
  if (signal?.aborted) throw signal.reason;
  // What the call's waits follow: the request's signal, and the event's teardown, which fails
  // them as the request's own abort does when it comes first.
  const waits = cancel && signal ? WorkersAbortSignal.any([signal, cancel]) : (cancel ?? signal);
  // What its cache mode makes workerd send (`addCacheHeaders`), and the `cf` the far side reads,
  // each time (`cfBlobOf`, which refuses a `cacheTtl` the mode cannot go with).
  const cacheMode = cacheModes.get(req);
  const cf = cfBlobOf(cfOf(req), cacheMode, policy);
  const mode = redirectModeOf(req);
  const urls = [req.url];
  // The far side reads the URL without its credentials and fragment.
  if (sentUrl(req.url) !== req.url) req = new Self(sentUrl(req.url), req);
  // A buffer's bytes, read once: they give its length, and a redirect may send them again.
  let bytes: ArrayBuffer | null = null;
  let hasBody = req.body !== null;
  if (hasBody && rewindable.has(req)) {
    bytes = await req.arrayBuffer();
    req = new Self(req, { body: bytes });
  } else if (hasBody && isWorkerStream(req.body))
    // Its values as workerd's pump sends them, the far side reading to where one fails.
    req = new Self(req, { body: sentValues(req.body, "end") });
  let headers = copyHostHeaders(req.headers);
  for (;;) {
    // Aborted once the call began: as workerd's wait fails (its own check comes first only).
    if (signal?.aborted) throw tunneledAbort(signal);
    if (event?.down) return never<Response>();
    const length = bytes ? bytes.byteLength : knownStreamLength(req.body);
    addCacheHeaders(headers, cacheMode);
    const sent = framedRequest(farRequest(req, cacheMode, cf), headers, length);
    // The far side reads the call's own signal (`callSignal`), which it makes its request's.
    const call = signal ? callSignal(signal) : undefined;
    if (call)
      Object.defineProperty(sent, "signal", {
        get: () => call.signal,
        configurable: true,
        enumerable: false,
      });
    let res: Response;
    try {
      res = await unlessTornDown(
        event,
        whileWaiting(cancel ? sendGoing(sent, send, cancel) : send(sent), waits),
        dropAnswer,
      );
    } catch (e) {
      call?.over();
      throw e;
    }
    const status = res.status;
    const answer = () => {
      // Its body follows the request's own signal only: a listener on the event's teardown would
      // keep the answer's stream, and the Durable Object behind it, in memory while the event lives.
      const out = crossedResponse(res, urls.at(-1), urls.length > 1, req.method, signal, {
        asSent,
        over: call?.over,
      });
      fetcherAnswers.add(out);
      return out;
    };
    if (!REDIRECT_STATUSES.has(status) || mode === "manual") return answer();
    call?.over();
    if (mode === "error") {
      dropAnswer(res);
      throw new TypeError(REDIRECT_REFUSED);
    }
    // An empty Location is none: workerd's headers drop it.
    const location = hostGet(res.headers, "location");
    if (!location) return answer();
    await unlessTornDown(event, drain(res.body, waits));
    const base = urls.at(-1) as string;
    const next = redirectTarget(utf8Text(location), base);
    if (!next) throw new TypeError("Invalid Location header; unable to follow redirect.");
    if (urls.length - 1 >= MAX_REDIRECT_COUNT)
      throw new TypeError(`Too many redirects.${urls.join(", ")}`);
    headers = copyHostHeaders(headers);
    if (policy.stripAuthorization !== false && new URL(base).origin !== next.origin)
      headers.delete("authorization");
    urls.push(next.href);
    if (status !== 303 && hasBody && !bytes) throw new TypeError(ONE_TIME_BODY);
    let method = req.method;
    if (
      ((status === 301 || status === 302) && method === "POST") ||
      (status === 303 && method !== "HEAD")
    ) {
      method = "GET";
      hasBody = false;
      bytes = null;
    }
    // The same request, as workerd's goes on: its cache mode and `cf` are sent again (above).
    req = new Self(sentUrl(next.href), { method, headers, body: bytes, redirect: "manual" });
  }
}

/**
 * Sends `sent` with `send` in a stateless event whose teardown aborts `cancel`: the far side sees
 * its client go away (the request's signal aborts, with workerd's reason) when the event is torn
 * down before it answered, as workerd's cancelled subrequest drops the far side's request.
 */
function sendGoing(
  sent: Request,
  send: (req: Request) => Promise<Response>,
  cancel: AbortSignal,
): Promise<Response> {
  const gone = new AbortController();
  const leave = () => gone.abort(cancel.reason);
  cancel.addEventListener("abort", leave, { once: true });
  Object.defineProperty(sent, "signal", {
    value: WorkersAbortSignal.any([sent.signal, gone.signal]),
    configurable: true,
  });
  const answered = send(sent);
  const done = () => cancel.removeEventListener("abort", leave);
  answered.then(done, done);
  return answered;
}

/** Whether the host is Node, whose `fetch()` (undici's) hands a 3xx back under "manual". */
const ON_NODE =
  (globalThis as { process?: { release?: { name?: string } } }).process?.release?.name === "node";

/**
 * The host init a Worker's `fetch()` sends `from` with (`init`, as the host takes it): on Node, with
 * the redirect mode Worker code reads on it (`mode`) when the host would read another: a request
 * the Worker received is "manual" on workerd, so passing it on hands a redirect back
 * (statewalker/cellb.dev#532). A browser's "manual" is an opaque answer.
 */
function hostFetchInit(
  from: Request | undefined,
  mode: RequestRedirect,
  init: RequestInit | undefined,
): RequestInit | undefined {
  if (!ON_NODE || !from || init?.redirect !== undefined || mode === hostRedirect.call(from))
    return init;
  return { ...init, redirect: mode };
}

/**
 * `input` and `init` as the host's fetch takes them, a body Worker code gave as a stream (the
 * init's, else the request's) sent as workerd's pump sends its values (`sentBody`): the host's own
 * fetch takes a Uint8Array alone.
 */
function sendingValues(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): [RequestInfo | URL, RequestInit | undefined] {
  const own = init?.body;
  const body = own !== undefined ? own : input instanceof HostRequest ? input.body : null;
  if (!(body instanceof ReadableStream) || !isWorkerStream(body)) return [input, init];
  const extra: Record<string, unknown> = { body: sentValues(body), duplex: "half" };
  if (init === undefined) return [input, extra as RequestInit];
  const proto = Object.getPrototypeOf(init);
  if (proto === Object.prototype || proto === null) return [input, { ...init, ...extra }];
  const dict: Record<string, unknown> = {};
  for (const k of REQUEST_INIT) {
    const v = (init as Record<string, unknown>)[k];
    if (v !== undefined) dict[k] = v;
  }
  return [input, Object.assign(dict, extra) as RequestInit];
}

/** The headers the host's own fetch sends for `req` (not the ones Worker code reads). */
const hostRequestHeaders = Object.getOwnPropertyDescriptor(HostRequest.prototype, "headers")
  ?.get as (this: Request) => Headers;

/**
 * `input` and `init` as the host's fetch takes them: without `transfer-encoding`, which kj reads
 * as the body's framing and undici refuses (a request that crossed a Fetcher with a stream body
 * carries one, `framedRequest`, and a copy of it too).
 */
function unframed(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): [RequestInfo | URL, RequestInit | undefined] {
  const framed =
    init?.headers !== undefined
      ? new HostHeaders(init.headers).has("transfer-encoding")
      : input instanceof HostRequest && hostRequestHeaders.call(input).has("transfer-encoding");
  if (!framed) return [input, init];
  const req = new CellsRequest(input as RequestInfo, init);
  const headers = new HostHeaders(hostRequestHeaders.call(req));
  headers.delete("transfer-encoding");
  return [
    withCf(new CellsRequest(req, { headers }), (init as { cf?: unknown } | undefined)?.cf),
    undefined,
  ];
}

/**
 * The mark of a fetch to the host's network (core/network.ts's `guardedFetch`, which sets this
 * registered symbol): it takes the host's RequestInit, so a request's cache mode goes to it as the
 * host's "no-store", for which Node's fetch and a browser's add workerd's headers themselves
 * (`Cache-Control` and `Pragma` "no-cache", each unless the request has its own), a browser
 * without the CORS preflight the same headers set on the request would need cross-origin.
 */
export const HOST_NETWORK_FETCH: unique symbol = Symbol.for("cellb.hostNetworkFetch") as never;

/** The mark of `workersFetch`'s fetch: it reads a request's cache mode itself. */
const WORKERS_FETCH = Symbol("cellb.workersFetch");

type MarkedFetch = typeof fetch & { [HOST_NETWORK_FETCH]?: boolean; [WORKERS_FETCH]?: boolean };

/**
 * Worker code's `fetch()` over `base` (the host's, or a Fetcher's): the request read as workerd's
 * Request reads it under the project's flags (`policy`: its method, `cache`, `cf` and `redirect`,
 * refused with workerd's errors before anything is sent), headers of any text sent as their UTF-8,
 * and the response presented as workerd's (its reason phrase "" unless ASCII, as workerd reads
 * one). A request with a cache mode goes with the headers workerd adds for it, its `cf` checked
 * against the mode: to the host's network (`HOST_NETWORK_FETCH`) as the host's "no-store", which
 * adds them; to another `workersFetch` with the mode, which it reads; to anything else (a
 * Fetcher, a host's own fetch) on the request, the mode kept for a Fetcher's `cf`. The host's
 * own "no-cache" would add others (`max-age=0`). A request whose redirect mode is "error" is sent
 * as "manual", and a redirect answered to it is refused with workerd's error (the host's own
 * would be its "fetch failed"); on Node, one the Worker received is sent "manual" (`hostFetchInit`).
 * A URL's credentials are not sent but kept in the answer's `url` (as workerd's Request holds
 * them), and no `transfer-encoding` goes to the host (`unframed`). Wrapping twice changes nothing.
 * While `scope`'s Worker runs at global scope, it rejects with workerd's error before it reads
 * anything (`IoContext::current()` comes first in workerd's `fetchImpl`).
 */
export function workersFetch(
  base: typeof globalThis.fetch,
  policy: RedirectPolicy = {},
  scope?: GlobalScopeState,
): typeof globalThis.fetch {
  const Self = requestClassOf(policy);
  const network = (base as MarkedFetch)[HOST_NETWORK_FETCH] === true;
  const nested = (base as MarkedFetch)[WORKERS_FETCH] === true;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    refuseAtGlobalScope(scope);
    // A stateless event's subrequest goes with its event: cancelled when it is torn down, and
    // never sent once it is (core/event-work.ts, statewalker/cellb.dev#547).
    const event = currentEvent();
    if (event?.down) return never<Response>();
    const from = input instanceof HostRequest ? input : undefined;
    const checked = hostRequestInit(init, policy);
    const { mode, cache } = requestTraits(input, init, checked);
    const credentialed = credentialedUrl(input);
    let res: Response;
    if (cache === undefined && mode !== "error") {
      const host = textTypedInit(hostFetchInit(from, mode, checked.host), checked.text, from);
      const sent = from
        ? hostRequest(from)
        : credentialed === undefined
          ? input
          : withoutCredentials(credentialed);
      const sentInit = withCancel(withSignal(host, signalFor(input, host, true)), sent, event);
      res = await unlessTornDown(
        event,
        nested ? base(sent, sentInit) : base(...unframed(...sendingValues(sent, sentInit))),
        dropAnswer,
      );
    } else {
      // workerd's Request, as its fetch() sends it: without a signal a subrequest does not take.
      const req = subrequestOf(input as RequestInfo, init, Self);
      cfBlobOf(cfOf(req), cache, policy);
      if (!network && !nested) addCacheHeaders(req.headers, cache);
      const hostInit: RequestInit = withCancel({}, req, event) ?? {};
      if (network && cache !== undefined) hostInit.cache = "no-store";
      if (mode === "error") hostInit.redirect = "manual";
      res = await unlessTornDown(
        event,
        nested
          ? base(req, hostInit)
          : base(
              ...unframed(...sendingValues(hostRequest(req), hostFetchInit(req, mode, hostInit))),
            ),
        dropAnswer,
      );
      if (
        mode === "error" &&
        (REDIRECT_STATUSES.has(res.status) || res.type === "opaqueredirect")
      ) {
        res.body?.cancel().catch(() => {});
        throw new TypeError(REDIRECT_REFUSED);
      }
    }
    const out = presentResponse(receivedLength(res), WorkersResponse, true);
    if (credentialed !== undefined && !out.redirected)
      Object.defineProperty(out, "url", {
        value: withoutFragment(credentialed),
        enumerable: true,
        configurable: true,
      });
    return out;
  }) as MarkedFetch;
  return Object.defineProperty(fetch, WORKERS_FETCH, { value: true });
}

/**
 * `res`, a server's answer, its body's length noted where workerd knows it: the server's
 * `Content-Length`, unless the body was decoded (a `Content-Encoding` other than identity), which
 * changes the length. An answer a Fetcher's Worker made keeps what its body holds.
 */
function receivedLength(res: Response): Response {
  // A body from elsewhere, which workerd's server writes once the caller's handler is done.
  noteProxiedBody(res.body);
  const network = res.type === "basic" || res.type === "cors";
  if (!network || res.body === null || bodyLength(res.body) !== undefined) return res;
  const length = res.headers.get("content-length");
  const encoding = res.headers.get("content-encoding");
  if (
    length !== null &&
    /^\d+$/.test(length) &&
    (encoding === null || /^identity$/i.test(encoding))
  )
    noteBodyLength(res.body, Number(length));
  return res;
}
