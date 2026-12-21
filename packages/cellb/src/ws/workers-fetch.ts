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
  inherits,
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
 * workerd's `Request`: its headers are the text Worker code set (kept as UTF-8, as the host
 * holds bytes), and any host Request is one (`instanceof Request`).
 */
export class WorkersRequest extends CellsRequest {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    super(input, hostRequestInit(init));
  }

  override get headers(): Headers {
    return presentHeaders(super.headers);
  }

  override clone(): Request {
    return presentRequest(super.clone());
  }
}

/**
 * `Request` as workerd has it without `cache_option_enabled` (before compatibility date
 * 2024-11-11, or with `cache_option_disabled`): a RequestInit's `cache` is refused, as
 * `RequestInitializerDict::validate` refuses it (http.c++).
 */
export function cachelessRequest<C extends new (...args: any[]) => Request>(Base: C): C {
  return class Request extends Base {
    constructor(...args: any[]) {
      if ((args[1] as RequestInit | undefined)?.cache !== undefined)
        throw new Error("The 'cache' field on 'RequestInitializerDict' is not implemented.");
      super(...args);
    }
  };
}

/** workerd's `Request` without `cache_option_enabled` (cachelessRequest). */
export const CachelessWorkersRequest = cachelessRequest(WorkersRequest);

type WorkersResponseInit = ResponseInit & { webSocket?: CfWebSocket | null };

/**
 * A ResponseInit (or a Response, whose status, status text, headers and WebSocket workerd
 * copies) as the host's: the status text checked as workerd checks it, and with the headers as
 * the bytes the host holds. `text` is the status text the host's bytes cannot give back.
 */
function hostResponseInit(
  init: WorkersResponseInit | Response | null | undefined,
  pedantic: boolean,
): { init: WorkersResponseInit; text?: string } {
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
    };
  }
  const given = init.statusText;
  const bytes = given === undefined ? undefined : utf8Bytes(checkStatusText(`${given}`, pedantic));
  const statusText = bytes === undefined ? undefined : hostReasonBytes(bytes);
  return {
    init: {
      status: init.status,
      statusText,
      headers: init.headers === undefined ? undefined : textInitBytes(init.headers),
      webSocket: init.webSocket,
    },
    text: statusText === bytes ? undefined : utf8Text(bytes as string),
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
    for (const k of ["headers", "cf"]) {
      const d = Object.getOwnPropertyDescriptor(this, k);
      if (!d) continue;
      if (k === "headers") d.value = presentHeaders(copyHostHeaders(d.value as Headers));
      Object.defineProperty(copy, k, d);
    }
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
          statusText: statusTextOf(from),
          webSocket: (from as { webSocket?: CfWebSocket | null }).webSocket ?? null,
        }
      : init;
    return new Self(json ?? "undefined", { ...dict, headers });
  }

  static override redirect(url: string | URL, status?: number): Response {
    // biome-ignore lint/complexity/noThisInStatic: the class called, and its parent's helper
    return presentResponse(super.redirect(url, status), this);
  }

  static override error(): Response {
    // biome-ignore lint/complexity/noThisInStatic: the class called, and its parent's helper
    return presentResponse(super.error(), this);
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
  return res;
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
  const headers = res.headers;
  if (
    !statusTexts.has(res) &&
    !(presented && nonAscii(hostStatusText.call(res))) &&
    !textBeyondAscii(headers)
  )
    return res;
  const webSocket = (res as { webSocket?: CfWebSocket | null }).webSocket ?? null;
  const out = new CellsResponse(webSocket ? null : res.body, {
    status: res.status,
    statusText: statusBytesOf(res),
    headers: copyHostHeaders(headers),
    webSocket,
  });
  for (const k of ["cf", "url"]) {
    const d = Object.getOwnPropertyDescriptor(res, k);
    if (d) Object.defineProperty(out, k, d);
  }
  if (res.url && !Object.hasOwn(out, "url"))
    Object.defineProperty(out, "url", { value: res.url, enumerable: true });
  return out;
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
