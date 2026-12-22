/**
 * workerd's `Request` and `Response` for Worker code (statewalker/cellb.dev#530), over the host's
 * own: their headers and status texts hold any text, kept by the host as its UTF-8, one
 * character per byte (fetch-text.ts). Worker code gets these classes as its globals; a host
 * Request or Response it receives (an incoming request, a `fetch()` result, a stub's answer) is
 * one of them by its prototype alone (`presentRequest`, `presentResponse`), and what goes back to
 * the host is the host's bytes (`hostRequest`, `hostResponse`), the very object when it holds
 * ASCII alone.
 */

import { bodyCodingOf, decodedOnRead } from "./body-codings.js";
import { bodyErrorsAsWorkerd } from "./body-errors.js";
import { bodyLength, carryBodyLength, noteBodyLength, noteProxiedBody } from "./body-length.js";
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
} from "./fetch-text.js";
import { ignoreForSubrequests, signalFor, takesIgnoredSignal } from "./request-signal.js";
import { CellsResponse, type CfWebSocket } from "./server.js";
import { CellsRequest } from "./upgrade.js";
import { followsSignal, tunneledAbort } from "./workers-abort.js";

/** The host's own classes, as this module sees them (it is external to user bundles). */
const HostRequest = globalThis.Request;
const HostResponse = globalThis.Response;
const HostHeaders = globalThis.Headers;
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
 * `init` as the host's Request takes it: its headers the bytes a host Request holds, in a host
 * Headers (Worker code wrote them as text: a record, pairs, or a Headers of these classes, which
 * gives text), its `redirect` checked and spelled as workerd's (`redirectValue`). An object that
 * is not a plain one gives its members read one by one, as the host reads a dictionary; a Request
 * its host redirect mode (`hostRedirectOf`: Worker code reads the copy's own, `requestTraits`). A
 * host Headers goes as it is, so an init converted once is not converted again.
 */
export function hostRequestInit(
  init?: RequestInit | null,
  acceptsRedirectError = false,
): RequestInit | undefined {
  if (init === undefined || init === null || typeof init !== "object") return init ?? undefined;
  const proto = Object.getPrototypeOf(init);
  const plain = proto === Object.prototype || proto === null;
  const request = !plain && init instanceof HostRequest;
  const headers = init.headers;
  const bytes = headers === undefined ? undefined : hostHeadersOf(headers);
  const given = request ? undefined : init.redirect;
  const redirect = request
    ? hostRedirect.call(init as Request)
    : given === undefined
      ? undefined
      : redirectValue(given, acceptsRedirectError);
  // The host reads a Request's members through its getters: `redirect` gives Worker code's mode.
  const same = request ? redirect === redirectModeOf(init as Request) : redirect === given;
  if (bytes === headers && same) return init;
  if (plain) {
    const out: RequestInit = { ...init };
    if (bytes !== undefined) out.headers = bytes;
    if (redirect !== undefined) out.redirect = redirect;
    return out;
  }
  const dict: Record<string, unknown> = {};
  for (const k of REQUEST_INIT) {
    if (k === "headers" || k === "redirect") continue;
    const v = (init as Record<string, unknown>)[k];
    if (v !== undefined) dict[k] = v;
  }
  if (bytes !== undefined) dict.headers = bytes;
  if (redirect !== undefined) dict.redirect = redirect;
  return dict as RequestInit;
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
 * The redirect mode and rewindable body a request made from `input` and `init` has, read before
 * the host's constructor takes the input's body: workerd's Request constructor.
 */
function requestTraits(
  input: RequestInfo | URL,
  init: RequestInit | null | undefined,
  hostInit: RequestInit | undefined,
): { mode: RequestRedirect; rewinds: boolean } {
  const from = input instanceof HostRequest ? input : undefined;
  const fromMode = (): RequestRedirect => (from ? redirectModeOf(from) : "follow");
  const fromRewinds = (): boolean => !from || from.body === null || rewindable.has(from);
  if (init === undefined || init === null || typeof init !== "object")
    return { mode: fromMode(), rewinds: fromRewinds() };
  if (init instanceof HostRequest)
    return {
      mode: redirectModeOf(init),
      rewinds: init.body === null || rewindable.has(init),
    };
  const body = hostInit?.body;
  return {
    mode: hostInit?.redirect ?? fromMode(),
    rewinds: body === undefined ? fromRewinds() : !streamed(body),
  };
}

/**
 * The `cf` a Request was made with, as workerd keeps it (cloned through JSON): what the Cache API
 * reads its `cacheKey` from.
 */
const requestCfs = new WeakMap<Request, unknown>();

/** The `cf` of `req`: the one it was made with, else its own (an incoming request's). */
export const requestCf = (req: Request): unknown =>
  requestCfs.has(req) ? requestCfs.get(req) : (req as { cf?: unknown }).cf;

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
 * The request Worker code sends with a stub's `fetch(input, init)` (a Durable Object's, a
 * service's): workerd's Request, without a signal a subrequest does not take
 * (ws/request-signal.ts), as workerd's `fetch` drops it.
 */
export function subrequestOf(
  input: RequestInfo | URL,
  init?: RequestInit,
  Self: typeof WorkersRequest = WorkersRequest,
): WorkersRequest {
  const hostInit = hostRequestInit(init, Self.acceptsRedirectError);
  return new Self(input, withSignal(hostInit, signalFor(input, hostInit, true)));
}

/**
 * workerd's `Request`: its headers are the text Worker code set (kept as UTF-8, as the host
 * holds bytes), and any host Request is one (`instanceof Request`). A copy of an incoming
 * request (`new Request(request)`, `request.clone()`) takes its signal as Worker code reads it,
 * one a subrequest does not take included (ws/request-signal.ts), as workerd's copy keeps it.
 */
export class WorkersRequest extends CellsRequest {
  /** `fetch_redirect_error`: `redirect: "error"` is taken (else refused, as workerd does). */
  static readonly acceptsRedirectError: boolean = false;

  constructor(input: RequestInfo | URL, init?: RequestInit) {
    const accepts = (new.target as typeof WorkersRequest | undefined)?.acceptsRedirectError;
    const hostInit = hostRequestInit(init, accepts === true);
    const { mode, rewinds } = requestTraits(input, init, hostInit);
    const credentialed = credentialedUrl(input);
    const sentInit = withSignal(hostInit, signalFor(input, hostInit, false));
    super(
      credentialed !== undefined && !(input instanceof HostRequest)
        ? withoutCredentials(credentialed)
        : input,
      sentInit,
    );
    if (takesIgnoredSignal(input, hostInit)) ignoreForSubrequests(super.signal);
    // The host's signal follows the one given, which workerd's Request holds (workers-abort.ts).
    const given = (sentInit as { signal?: AbortSignal | null } | undefined)?.signal;
    const source = given !== undefined ? given : input instanceof HostRequest ? input.signal : null;
    if (source) followsSignal(super.signal, source);
    if (mode !== hostRedirect.call(this)) redirectModes.set(this, mode);
    if (rewinds && this.body !== null) rewindable.add(this);
    if (credentialed !== undefined) credentialedUrls.set(this, credentialed);
    // The init's `cf`, else the input Request's, as workerd's constructor takes it.
    const givenCf = (init as { cf?: unknown } | null | undefined)?.cf;
    const cf = givenCf ?? (input instanceof HostRequest ? requestCf(input) : undefined);
    if (cf !== undefined && cf !== null)
      try {
        requestCfs.set(this, JSON.parse(JSON.stringify(cf)));
      } catch {
        // One that is no JSON is not a cache key either.
      }
  }

  override get headers(): Headers {
    return presentHeaders(super.headers);
  }

  /** workerd's: with the credentials it was given (`http://user:pass@host/`). */
  override get url(): string {
    return credentialedUrls.get(this) ?? super.url;
  }

  /** workerd's: "follow", "manual" (an incoming request's), or "error". */
  override get redirect(): RequestRedirect {
    return redirectModeOf(this);
  }

  override clone(): Request {
    const copy = presentRequest(super.clone());
    if (requestCfs.has(this)) requestCfs.set(copy, requestCfs.get(this));
    const mode = redirectModes.get(this);
    if (mode !== undefined) redirectModes.set(copy, mode);
    if (rewindable.has(this)) rewindable.add(copy);
    const url = credentialedUrls.get(this);
    if (url !== undefined) credentialedUrls.set(copy, url);
    // workerd's clone keeps the guard of the headers it copies, and the signal.
    if (isImmutableHeaders(this.headers)) immutableHeaders(copy.headers);
    if (Object.getOwnPropertyDescriptor(this, "signal")) {
      const signal = this.signal;
      Object.defineProperty(copy, "signal", { configurable: true, get: () => signal });
    }
    return copy;
  }
}

/** workerd's `Request` under `fetch_redirect_error`: `redirect: "error"` is taken. */
export class RedirectErrorWorkersRequest extends WorkersRequest {
  static override readonly acceptsRedirectError: boolean = true;
}

/** workerd's `Request` without `cache_option_enabled` (cachelessRequest). */
export const CachelessWorkersRequest = cachelessRequest(WorkersRequest);
/** workerd's `Request` under `fetch_redirect_error` without `cache_option_enabled`. */
export const CachelessRedirectErrorWorkersRequest = cachelessRequest(RedirectErrorWorkersRequest);

/**
 * `Request` as workerd has it without `cache_option_enabled` (before compatibility date
 * 2024-11-11, or with `cache_option_disabled`): a RequestInit's `cache` is refused, as
 * `RequestInitializerDict::validate` refuses it (http.c++).
 */
export function cachelessRequest<C extends new (...args: any[]) => Request>(Base: C): C {
  return class Request extends Base {
    constructor(...args: any[]) {
      if (givesCache(args[1])) throw new Error(CACHE_FIELD_REFUSAL);
      super(...args);
    }
  };
}

/** What workerd's `RequestInitializerDict::validate` says of `cache` without the flag. */
const CACHE_FIELD_REFUSAL = "The 'cache' field on 'RequestInitializerDict' is not implemented.";

/**
 * Whether an init gives `cache` as a RequestInitializerDict: a Request given as the init is
 * none (workerd copies its cache mode), and an undefined `cache` is no field.
 */
const givesCache = (init: unknown): boolean =>
  typeof init === "object" &&
  init !== null &&
  !(init instanceof HostRequest) &&
  (init as RequestInit).cache !== undefined;

/**
 * `fetch()` as workerd has it without `cache_option_enabled`: its RequestInit is the same
 * dictionary as `new Request()`'s, so a `cache` in it rejects the call (cachelessRequest).
 */
export function cachelessFetch(base: typeof fetch): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) =>
    givesCache(init)
      ? Promise.reject(new Error(CACHE_FIELD_REFUSAL))
      : base(input, init)) as typeof fetch;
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
 * A ResponseInit (or a Response, whose status, status text, headers and WebSocket workerd
 * copies) as the host's: the status text checked as workerd checks it, and with the headers as
 * the bytes the host holds. `text` is the status text the host's bytes cannot give back.
 */
function hostResponseInit(
  init: WorkersResponseInit | Response | null | undefined,
  pedantic: boolean,
): { init: WorkersResponseInit; text?: string; empty?: boolean; manual?: boolean } {
  if (init === undefined || init === null) return { init: {} };
  if (init instanceof HostResponse) {
    const text = statusTexts.get(init);
    return {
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
  };
}

/**
 * workerd's `Response`: its status text and headers hold any text (a status text no control
 * character but a tab), kept as UTF-8, as the host holds bytes; `{ status: 101, webSocket }` as
 * CellsResponse takes it. Any host Response is one (`instanceof Response`).
 */
export class WorkersResponse extends CellsResponse {
  /** `pedantic_wpt`: a status text is the Fetch standard's reason phrase. */
  static readonly pedanticStatusText: boolean = false;

  constructor(body?: BodyInit | null, init?: WorkersResponseInit | Response) {
    const pedantic = (new.target as typeof WorkersResponse | undefined)?.pedanticStatusText;
    const host = hostResponseInit(init, pedantic === true);
    super(body, host.init);
    if (host.text !== undefined) statusTexts.set(this, host.text);
    if (host.empty) emptyStatusTexts.add(this);
    if (host.manual) manualBodies.add(this);
    // A browser's response keeps its headers as its own (CellsResponse): they present text too.
    const own = Object.getOwnPropertyDescriptor(this, "headers");
    if (own?.value) presentHeaders(own.value as Headers);
  }

  override get headers(): Headers {
    return presentHeaders(super.headers);
  }

  override get statusText(): string {
    return statusTextOf(this);
  }

  override clone(): Response {
    if ((this as { webSocket?: unknown }).webSocket)
      throw new TypeError("Cannot clone a response to a WebSocket handshake.");
    const body = this.body;
    const copy = super.clone();
    // Both tee'd branches (this response's body is one now) hold what the body held.
    carryBodyLength(body, this.body);
    carryBodyLength(body, copy.body);
    Object.setPrototypeOf(copy, Object.getPrototypeOf(this));
    const text = statusTexts.get(this);
    if (text !== undefined) statusTexts.set(copy, text);
    if (emptyStatusTexts.has(this)) emptyStatusTexts.add(copy);
    if (manualBodies.has(this)) manualBodies.add(copy);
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

// A response the host made (a `fetch()` result) has no WebSocket of its own: null, as on workerd.
Object.defineProperty(WorkersResponse.prototype, "webSocket", {
  get: () => null,
  configurable: true,
});

// Reading a body that fails rejects with the stream's error, as workerd's does (a browser's
// `TypeError: Failed to fetch` otherwise).
bodyErrorsAsWorkerd(WorkersResponse.prototype);
bodyErrorsAsWorkerd(WorkersRequest.prototype);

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
    !textBeyondAscii(res.headers)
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
  const out = new CellsResponse(webSocket ? null : res.body, {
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
 * `body` as a Fetcher's answer gives it to a caller whose request had `signal`: once the signal
 * aborts, a read fails as workerd's does (`tunneledAbort`) and `body` is cancelled; a body read to
 * its end before is not touched. A byte stream, as the host's and workerd's bodies are (BYOB
 * readers work); chunks are copied, since enqueueing into one detaches their buffers. It holds
 * what `body` holds: its length, where known (body-length.ts).
 */
function abortableBody(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  const source = body.getReader();
  let onAbort = (): void => {};
  const settle = () => signal.removeEventListener("abort", onAbort);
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
 * handed over as it is.
 */
export function crossedResponse(
  res: Response,
  url?: string,
  redirected = false,
  method?: string,
  signal?: AbortSignal,
): Response {
  // A body from elsewhere, which workerd's server writes once the caller's handler is done.
  noteProxiedBody(res.body);
  if (handsOver(res)) return presentResponse(res);
  const text = reasonPhrase(res);
  if (res.bodyUsed || res.body?.locked) return crossedInPlace(res, text, url, redirected);
  const bytes = utf8Bytes(text);
  const statusText = hostReasonBytes(bytes);
  // The answer to a HEAD request has no body (workerd's makeHttpResponse): the sender's is read
  // to its end and dropped, as workerd's server discards it.
  const head = method?.toUpperCase() === "HEAD" && res.body !== null;
  if (head) discard(res.body as ReadableStream);
  const sent = head ? null : res.body;
  const body = sent && signal ? abortableBody(sent, signal) : sent;
  // An answer sent as it is (`encodeBody: "manual"`) in a coding workerd knows: the caller reads it
  // decoded, as workerd's makeHttpResponse reads the bytes the other side sent, and a server sends
  // the bytes on as they came (body-codings.ts; statewalker/cellb.dev#574).
  const coding =
    body && manualBodies.has(res)
      ? bodyCodingOf(hostGet(res.headers, "content-encoding"))
      : undefined;
  const out = new CellsResponse(body && coding ? decodedOnRead(body, coding) : body, {
    status: res.status,
    statusText,
    headers: crossingHeaders(res.headers),
  });
  if (coding) noteProxiedBody(out.body);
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
    const copy = new WorkersRequest(v);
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
 * text beyond ASCII, else a host Request with their bytes, its body moved to it.
 */
export function hostRequest(req: Request): Request {
  const headers = req.headers;
  if (!textBeyondAscii(headers)) return req;
  const out = new CellsRequest(req, { headers: copyHostHeaders(headers) });
  for (const k of ["cf", "signal"]) {
    const d = Object.getOwnPropertyDescriptor(req, k);
    if (d) Object.defineProperty(out, k, d);
  }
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

/** The compatibility flags workerd's Fetcher reads when it follows a redirect. */
export interface RedirectPolicy {
  /** `fetch_redirect_error`: `redirect: "error"` is taken, and refuses every redirect status. */
  readonly redirectError?: boolean;
  /**
   * `strip_authorization_on_cross_origin_redirect` (on from compatibility date 2025-09-01): a
   * redirect to another origin drops `Authorization`. Default: on.
   */
  readonly stripAuthorization?: boolean;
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

/** The project's `Request`: workerd's, taking `redirect: "error"` under `fetch_redirect_error`. */
export const requestClassOf = (policy?: RedirectPolicy): typeof WorkersRequest =>
  policy?.redirectError ? RedirectErrorWorkersRequest : WorkersRequest;

/** The statuses a Fetcher follows (workerd's `isRedirectStatusCode`), and how many times. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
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
 * Worker code's `fetch()` through a Fetcher (`ctx.exports`, a service binding, a Durable Object's
 * stub, the assets binding, a container's port, the Worker Loader's entrypoints): workerd's
 * `fetchImplNoOutputLock` over `send`, which delivers one request to the far side. The request is
 * workerd's Request, its `cf` carried, sent as the far side reads an incoming one (without its
 * credentials and fragment, redirect mode "manual", the headers kj keeps, its body framed:
 * `framedRequest`), and the answer is the caller's (`crossedResponse`). A redirect the far side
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
  const Self = policy.redirectError ? RedirectErrorWorkersRequest : WorkersRequest;
  // The first request is a subrequest: a signal a subrequest does not take stays behind
  // (ws/request-signal.ts).
  let req: Request = subrequestOf(input as RequestInfo, init, Self);
  // workerd checks it before the call: aborted, the call rejects with its very reason.
  const signal: AbortSignal | undefined = req.signal;
  if (signal?.aborted) throw signal.reason;
  const cf = (init as { cf?: unknown } | undefined)?.cf ?? (input as { cf?: unknown }).cf;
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
  }
  let headers = copyHostHeaders(req.headers);
  for (;;) {
    // Aborted once the call began: as workerd's wait fails (its own check comes first only).
    if (signal?.aborted) throw tunneledAbort(signal);
    const length = bytes ? bytes.byteLength : knownStreamLength(req.body);
    const sent = framedRequest(incomingRequest(req), headers, length);
    const res = await whileWaiting(send(withCf(sent, cf)), signal);
    const status = res.status;
    const answer = () => {
      const out = crossedResponse(res, urls.at(-1), urls.length > 1, req.method, signal);
      fetcherAnswers.add(out);
      return out;
    };
    if (!REDIRECT_STATUSES.has(status) || mode === "manual") return answer();
    if (mode === "error") {
      dropAnswer(res);
      throw new TypeError('Received a redirect response with redirect mode set to "error".');
    }
    // An empty Location is none: workerd's headers drop it.
    const location = hostGet(res.headers, "location");
    if (!location) return answer();
    await drain(res.body, signal);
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
    req = new Self(sentUrl(next.href), {
      method,
      headers,
      body: bytes,
      cache: req.cache,
      redirect: "manual",
    });
  }
}

/** Whether the host is Node, whose `fetch()` (undici's) hands a 3xx back under "manual". */
const ON_NODE =
  (globalThis as { process?: { release?: { name?: string } } }).process?.release?.name === "node";

/**
 * The host init a Worker's `fetch(input, init)` sends with: `init` as the host takes it
 * (`hostRequestInit`), and on Node the redirect mode Worker code reads on `input` when the host
 * would read another: a request the Worker received is "manual" on workerd, so passing it on
 * hands a redirect back (statewalker/cellb.dev#532). A browser's "manual" is an opaque answer.
 */
function hostFetchInit(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  acceptsRedirectError: boolean,
): RequestInit | undefined {
  const out = hostRequestInit(init, acceptsRedirectError);
  if (!ON_NODE || !(input instanceof HostRequest) || out?.redirect !== undefined) return out;
  const mode = redirectModeOf(input);
  return mode === hostRedirect.call(input) ? out : { ...out, redirect: mode };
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
 * Worker code's `fetch()` over `base` (the host's, or a Fetcher's): headers of any text sent as
 * their UTF-8, `redirect` checked as workerd's Request checks it (the project's `policy`) and
 * kept for a request the Worker received (`hostFetchInit`), a URL's credentials not sent but kept
 * in the answer's `url` (as workerd's Request holds them), no `transfer-encoding` (`unframed`),
 * and the response presented as workerd's (its reason phrase "" unless ASCII, as workerd reads
 * one). Wrapping twice changes nothing.
 */
export function workersFetch(base: typeof fetch, policy?: RedirectPolicy): typeof fetch {
  const acceptsRedirectError = policy?.redirectError === true;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const hostInit = hostFetchInit(input, init, acceptsRedirectError);
    const credentialed = credentialedUrl(input);
    const sent =
      input instanceof HostRequest
        ? hostRequest(input)
        : credentialed === undefined
          ? input
          : withoutCredentials(credentialed);
    const res = presentResponse(
      receivedLength(
        await base(...unframed(sent, withSignal(hostInit, signalFor(input, hostInit, true)))),
      ),
      WorkersResponse,
      true,
    );
    if (credentialed !== undefined && !res.redirected)
      Object.defineProperty(res, "url", {
        value: withoutFragment(credentialed),
        enumerable: true,
        configurable: true,
      });
    return res;
  }) as typeof fetch;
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
