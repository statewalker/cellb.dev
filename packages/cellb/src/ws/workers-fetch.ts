/**
 * workerd's `Request` and `Response` for Worker code (statewalker/cellb.dev#530), over the host's
 * own: their headers and status texts hold any text, kept by the host as its UTF-8, one
 * character per byte (fetch-text.ts). Worker code gets these classes as its globals; a host
 * Request or Response it receives (an incoming request, a `fetch()` result, a stub's answer) is
 * one of them by its prototype alone (`presentRequest`, `presentResponse`), and what goes back to
 * the host is the host's bytes (`hostRequest`, `hostResponse`), the very object when it holds
 * ASCII alone.
 */
import {
  byteEntries,
  checkStatusText,
  copyHostHeaders,
  holdsNonAscii,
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
import { CellsResponse, type CfWebSocket } from "./server.js";
import { CellsRequest } from "./upgrade.js";

/** The host's own classes, as this module sees them (it is external to user bundles). */
const HostRequest = globalThis.Request;
const HostResponse = globalThis.Response;
const HostHeaders = globalThis.Headers;
const hostStatusText = Object.getOwnPropertyDescriptor(HostResponse.prototype, "statusText")
  ?.get as (this: Response) => string;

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
 * `init` with its headers as the bytes a host Request holds, in a host Headers: Worker code wrote
 * them as text (a record, pairs, or a Headers of these classes, which gives text). A host Headers
 * goes as it is, so an init converted once is not converted again.
 */
export function hostRequestInit(init?: RequestInit | null): RequestInit | undefined {
  if (init === undefined || init === null || typeof init !== "object") return init ?? undefined;
  const headers = init.headers;
  if (headers === undefined) return init;
  const bytes = hostHeadersOf(headers);
  if (bytes === headers) return init;
  const proto = Object.getPrototypeOf(init);
  if (proto === Object.prototype || proto === null) return { ...init, headers: bytes };
  // A Request as init: its prototype's getters read one by one, as the host reads a dictionary.
  const dict: Record<string, unknown> = {};
  for (const k of REQUEST_INIT) {
    const v = (init as Record<string, unknown>)[k];
    if (v !== undefined) dict[k] = v;
  }
  dict.headers = bytes;
  return dict as RequestInit;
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
 * workerd's `Request`: its headers are the text Worker code set (kept as UTF-8, as the host
 * holds bytes), and any host Request is one (`instanceof Request`).
 */
export class WorkersRequest extends CellsRequest {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    super(input, hostRequestInit(init));
    // The init's `cf`, else the input Request's, as workerd's constructor takes it.
    const given = (init as { cf?: unknown } | null | undefined)?.cf;
    const cf = given ?? (input instanceof HostRequest ? requestCf(input) : undefined);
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

  override clone(): Request {
    const copy = presentRequest(super.clone());
    if (requestCfs.has(this)) requestCfs.set(copy, requestCfs.get(this));
    // workerd's clone keeps the guard of the headers it copies.
    if (isImmutableHeaders(this.headers)) immutableHeaders(copy.headers);
    return copy;
  }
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
 * The length of each response's body that was known when the response was made (a body that is
 * no stream), as workerd's `Body::tryGetLength` knows it: what it sends as `Content-Length`.
 */
const bodyLengths = new WeakMap<Response, number>();

/** The length of `res`'s body, if it was known when `res` was made. */
export const knownBodyLength = (res: Response): number | undefined => bodyLengths.get(res);

/** `res`, whose body is known to be `length` bytes long (a response read with its length). */
export function withKnownBodyLength<R extends Response>(res: R, length: number): R {
  bodyLengths.set(res, length);
  return res;
}

/** The UTF-8 length of `text`, a lone surrogate as the three bytes U+FFFD takes. */
function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00 && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/** The length of a body given to a Response, if it is no stream. */
function lengthOfBody(body: unknown): number | undefined {
  if (typeof body === "string") return utf8Length(body);
  if (typeof body === "number" || typeof body === "boolean" || typeof body === "bigint")
    return utf8Length(`${body}`);
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body.byteLength;
  if (typeof Blob === "function" && body instanceof Blob) return body.size;
  if (body instanceof URLSearchParams) return utf8Length(body.toString());
  return undefined;
}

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
    const length = body === undefined || body === null ? undefined : lengthOfBody(body);
    super(body, host.init);
    if (host.text !== undefined) statusTexts.set(this, host.text);
    if (host.empty) emptyStatusTexts.add(this);
    if (host.manual) manualBodies.add(this);
    if (length !== undefined && this.body !== null) bodyLengths.set(this, length);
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
    const copy = super.clone();
    Object.setPrototypeOf(copy, Object.getPrototypeOf(this));
    const text = statusTexts.get(this);
    if (text !== undefined) statusTexts.set(copy, text);
    if (emptyStatusTexts.has(this)) emptyStatusTexts.add(copy);
    if (manualBodies.has(this)) manualBodies.add(copy);
    const length = bodyLengths.get(this);
    if (length !== undefined) bodyLengths.set(copy, length);
    for (const k of ["headers", "cf", "url"]) {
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
 * Request(req)`, can).
 */
export function receivedRequest<R extends Request>(req: R): R {
  presentRequest(req);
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
 * fragment), it has no `cf`, and its headers are immutable to Worker code. Its body moves to it;
 * a WebSocket handshake is handed over as it is.
 */
export function crossedResponse(res: Response, url?: string): Response {
  if (handsOver(res)) return presentResponse(res);
  const text = reasonPhrase(res);
  if (res.bodyUsed || res.body?.locked) return crossedInPlace(res, text, url);
  const bytes = utf8Bytes(text);
  const statusText = hostReasonBytes(bytes);
  const out = new CellsResponse(res.body, {
    status: res.status,
    statusText,
    headers: copyHostHeaders(res.headers),
  });
  if (statusText !== bytes) statusTexts.set(out, text);
  if (text === "") emptyStatusTexts.add(out);
  if (url !== undefined)
    Object.defineProperty(out, "url", {
      value: withoutFragment(url),
      enumerable: true,
      configurable: true,
    });
  presentResponse(out);
  immutableHeaders(out.headers);
  return out;
}

/**
 * `crossedResponse` for a response whose body cannot move to a copy (its sender locked or read
 * it): the response itself, presented as the copy would be.
 */
function crossedInPlace(res: Response, text: string, url?: string): Response {
  withStatusText(presentResponse(res), text);
  if (url !== undefined)
    Object.defineProperty(res, "url", {
      value: withoutFragment(url),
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
 * Worker code's `fetch()` on a Fetcher answered in this process (the assets binding): the request
 * as the host's bytes, the answer as the caller on the far side of a Worker boundary gets it
 * (`crossedResponse`).
 */
export function crossingFetch(base: (req: Request) => Promise<Response>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new HostRequest(
      input instanceof HostRequest ? hostRequest(input) : input,
      hostRequestInit(init),
    );
    return crossedResponse(await base(req), req.url);
  }) as typeof fetch;
}

/**
 * Worker code's `fetch()` over `base` (the host's, or a Fetcher's): headers of any text sent as
 * their UTF-8, and the response presented as workerd's (its reason phrase "" unless ASCII, as
 * workerd reads one). Wrapping twice changes nothing.
 */
export function workersFetch(base: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) =>
    presentResponse(
      await base(input instanceof HostRequest ? hostRequest(input) : input, hostRequestInit(init)),
      WorkersResponse,
      true,
    )) as typeof fetch;
}
