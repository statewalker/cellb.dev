import {
  byteEntries,
  copyHostHeaders,
  hostGet,
  immutableHeaders,
  isImmutableHeaders,
  presentHeaders,
  presentsText,
} from "./fetch-text.js";

/**
 * Browsers silently drop FORBIDDEN request headers from `new Request(...)`: `Upgrade`,
 * and every `Sec-*` header such as `Sec-WebSocket-Protocol` (Node/undici keeps them).
 * Cloudflare code reads `request.headers.get("Upgrade")` and the offered subprotocols,
 * so the runtime re-attaches them as an own `headers` property backed by a standalone
 * `Headers` object (guard "none" accepts any name).
 *
 * These helpers move the bytes a host Headers holds (fetch-text.ts), whichever class presents
 * them, and the standalone `Headers` presents them as the request's own did: text to Worker
 * code for one of its requests (workers-fetch.ts), bytes otherwise.
 */
const isWebSocketHeader = (name: string) => name === "upgrade" || name.startsWith("sec-websocket-");

/**
 * `req` with `headers` as its own, presenting their bytes as `current` presents them, and as
 * immutable to Worker code as they were (statewalker/cellb.dev#274).
 */
function ownHeaders<R extends Request>(req: R, headers: Headers, current: Headers): R {
  if (presentsText(current)) presentHeaders(headers);
  if (isImmutableHeaders(current)) immutableHeaders(headers);
  Object.defineProperty(req, "headers", { value: headers, configurable: true, enumerable: true });
  return req;
}

/** The pairs of `extra` (bytes, from the host's own code; Headers of either class). */
const extraPairs = (extra?: HeadersInit): Iterable<[string, string]> =>
  extra instanceof Headers ? byteEntries(extra) : new Headers(extra);

export function withUpgrade<R extends Request>(
  req: R,
  value = "websocket",
  extra?: HeadersInit,
): R {
  const current = req.headers;
  const headers = copyHostHeaders(current);
  headers.set("Upgrade", value);
  for (const [k, v] of extraPairs(extra)) headers.set(k, v);
  return ownHeaders(req, headers, current);
}

/**
 * `req` with `extra` headers set on top of its own, as an own `headers` property (a standalone
 * `Headers`, which keeps the names a browser drops from Requests: `Cookie`, `Upgrade`, `Sec-*`).
 */
export function withHeaders<R extends Request>(req: R, extra: HeadersInit): R {
  const current = req.headers;
  const headers = copyHostHeaders(current);
  for (const [k, v] of extraPairs(extra)) headers.set(k, v);
  return ownHeaders(req, headers, current);
}

/**
 * Copies `Upgrade`, `Sec-WebSocket-*` and `Cookie` from `from` onto a rebuilt request (no-op if
 * none): a browser drops them from every `new Request()`.
 */
export function carryWebSocketHeaders<R extends Request>(from: Headers, to: R): R {
  const upgrade = hostGet(from, "upgrade");
  const cookie = hostGet(from, "cookie");
  if (cookie !== null && hostGet(to.headers, "cookie") !== cookie)
    withHeaders(to, [["cookie", cookie]]);
  if (!upgrade) return to;
  const extra: [string, string][] = [];
  for (const [k, v] of byteEntries(from))
    if (k !== "upgrade" && isWebSocketHeader(k)) extra.push([k, v]);
  return withUpgrade(to, upgrade, extra);
}

/**
 * Copies the framing a Worker gives a body (`Content-Length`, `Transfer-Encoding`) from `from`
 * onto a request of its own (no-op if none): a browser drops both from every `new Request()`, and
 * workerd's Fetcher sends the ones a Worker gives (workers-fetch.ts). Not for a request CellB sends
 * on: its transport frames the body itself.
 */
function carryFraming<R extends Request>(from: Headers, to: R): R {
  const carried: [string, string][] = [];
  for (const name of ["content-length", "transfer-encoding"]) {
    const value = hostGet(from, name);
    if (value !== null && hostGet(to.headers, name) !== value) carried.push([name, value]);
  }
  return carried.length > 0 ? withHeaders(to, carried) : to;
}

const HostRequest = globalThis.Request;

/**
 * `init` with `duplex: "half"` when its body is a stream: workerd takes a streamed request body
 * as it is, while Node's `Request` (undici) refuses one without that option.
 */
function streamingInit(init?: RequestInit): RequestInit | undefined {
  const body = init?.body as unknown;
  if (!body || (init as { duplex?: unknown }).duplex !== undefined) return init;
  // A Request (or another object) as init keeps its prototype getters (`method`, `headers`) only
  // as it is: a spread copies own properties alone.
  if (Object.getPrototypeOf(init) !== Object.prototype) return init;
  const streamed =
    body instanceof ReadableStream ||
    (typeof body === "object" &&
      typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function");
  return streamed ? ({ ...init, duplex: "half" } as RequestInit) : init;
}

/**
 * The `Request` global of Worker code. A browser drops `Upgrade`, `Sec-WebSocket-*`, `Cookie`,
 * `Content-Length` and `Transfer-Encoding` from every `new Request()`, so a Worker that copies an
 * upgrade request (`new Request(req)`, as partyserver does before it forwards a socket to its
 * Durable Object), a request with cookies, or one that frames its body would lose them; this one
 * carries them over, like the rest of the headers. Requests the host makes are instances too.
 */
export class CellsRequest extends HostRequest {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    super(input, streamingInit(init));
    // `init.headers` replaces the input's headers, as in `Request` itself.
    // Not a fresh `Headers` from a Request's own: a browser's would drop what it carries.
    const from =
      init?.headers !== undefined
        ? init.headers instanceof Headers
          ? init.headers
          : new Headers(init.headers)
        : input instanceof HostRequest
          ? input.headers
          : undefined;
    if (from) carryFraming(from, carryWebSocketHeaders(from, this));
  }

  override clone(): Request {
    return carryFraming(this.headers, carryWebSocketHeaders(this.headers, super.clone()));
  }

  static [Symbol.hasInstance](v: unknown): boolean {
    return v instanceof HostRequest;
  }
}
