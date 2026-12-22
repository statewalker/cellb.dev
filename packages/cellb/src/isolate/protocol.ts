import { fetchOverDuplex, serveFetchOverDuplex } from "@statewalker/webrun-http-streams";
import {
  callPort,
  duplexOverPort,
  getPortCloseSignal,
  listenPort,
  type MessageTarget,
  multiplexPort,
  NO_TIMEOUT,
  type PortMux,
  serveDuplexOverPort,
  structuredCodec,
} from "@statewalker/webrun-rpc";
import {
  domExceptionOf,
  ERROR_KINDS,
  fromEnhancedParts,
  isDomException,
  isNativeError,
} from "../core/error-serialization.js";
import {
  type ClassHandle,
  cross,
  isClassHandle,
  pipeTo,
  rpcPromise,
  STUB,
} from "../core/handles.js";
import { withUrl } from "../core/request-body.js";
import { bodyCodingOf, decodedOnRead, encodedSourceOf } from "../ws/body-codings.js";
import { bodyLength, noteBodyLength } from "../ws/body-length.js";
import {
  byteEntries,
  hostGet,
  immutableHeaders,
  isImmutableHeaders,
  presentHeaders,
} from "../ws/fetch-text.js";
import type { Frame } from "../ws/frames.js";
import { CellsResponse, CfWebSocket, takeClientEnd } from "../ws/server.js";
import { carryWebSocketHeaders } from "../ws/upgrade.js";
import {
  encodesBodyManually,
  hasStatusText,
  hostRedirectOf,
  hostRequest,
  hostResponse,
  incomingRequest,
  isFetcherAnswer,
  presentRequest,
  presentResponse,
  presentSentResponse,
  type RedirectPolicy,
  redirectModeOf,
  withManualEncoding,
  withRedirectMode,
  withStatusText,
} from "../ws/workers-fetch.js";

/**
 * Isolation for loaded Workers (celld runs each in its own V8 isolate): the loaded code runs
 * in a separate realm — a worker thread on Node, a Dedicated Worker in browsers — and talks
 * to the host over one MessagePort, multiplexed with `@statewalker/webrun-rpc`. The host keeps
 * everything else: bindings in the loaded Worker's env are reached through stubs, and its logs
 * come back for Tail Workers. Errors cross with their own properties (`name`, `code`, …).
 * Functions, `RpcTarget`s and stubs anywhere in a call or result cross by reference (as
 * workerd passes them): the far side gets a stub whose calls come back.
 *
 * Calls (one port, both directions; each names an `answer`, which the serving side keeps until
 * the caller has the result, so calls on it can be sent before then — promise pipelining):
 *   host → isolate   load {source|url, env, outbound}                     → loaded {exports}
 *                    call {name, method, args, props}                     → result
 *   isolate → host   log {level, args}
 *   either way       ref {id|on, path, args}  (a call on a stub of the other side's value, or
 *                                              on answer `on`: `path` is the property path
 *                                              called, [] the value itself)
 *                    release {id|answer}      (that stub was disposed or collected; the caller
 *                                              has that answer)
 * Fetches: one port per request (meta: its target and URL), HTTP/1.1 with streamed bodies,
 * as cells-http over a port (src/transport/port.ts): host → isolate to an export or facet,
 * isolate → host for the loaded code's global `fetch()` when a `globalOutbound` Fetcher routes it.
 * A WebSocket upgrade (host → isolate) has a port of its own instead, since HTTP/1.1 drops the
 * `Upgrade` header: its meta carries the request's method and headers; the isolate answers with
 * the response's head and closes the port. A 101's head carries the socket's own MessagePort,
 * transferred, and the frames the server sent before the 101 (replayed by the host's end): the
 * socket's frames then go straight between the client and the isolate, outside the multiplexer
 * and through no relay in the isolate, so open sockets hold none of its ports (it allows
 * `maxPorts` at once) and a socket's 1001 reaches its client before the isolate ends.
 */
export interface PortLike {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  addEventListener?(type: "message", fn: (e: { data: unknown }) => void): void;
  removeEventListener?(type: "message", fn: (e: { data: unknown }) => void): void;
  on?(type: "message", fn: (data: unknown) => void): void;
  off?(type: "message", fn: (data: unknown) => void): void;
  start?(): void;
}

/** Where a fetch goes in the isolate: an export of the loaded Worker, or one of its facets. */
export type FetchTarget =
  | { name: string; props?: unknown }
  | { className: string; cellKey: string };
type Fetch = (target: FetchTarget, req: Request) => Promise<Response>;

export type Call = <T = unknown>(msg: object) => Promise<T>;
type Handle = (msg: any) => Promise<unknown>;

/** What the host's end of an isolate's port knows of the code the isolate runs. */
export interface HostPortOptions {
  /**
   * The loaded code's request policy (its date and flags): a Fetcher of the host's it calls
   * builds the request and follows its redirects under it, as workerd's Fetcher does in the
   * calling isolate (statewalker/cellb.dev#609).
   */
  readonly requests?: RedirectPolicy;
}

/**
 * The host's end of an isolate's port: one webrun-rpc multiplexer over it, a calls port on
 * which each side calls the other (`callPort`/`listenPort`, no timeout: a call lasts as long
 * as the work it starts), and a port per fetch. `outbound` serves the loaded code's global
 * `fetch()` (its `globalOutbound` Fetcher).
 */
export async function hostPort(
  port: PortLike,
  handle: Handle,
  outbound?: (req: Request) => Promise<Response>,
  options: HostPortOptions = {},
): Promise<{ call: Call; fetch: Fetch; close(reason: unknown): Promise<void> }> {
  const bodies = new Bodies();
  const mux = multiplexPort(messageTarget(port), {
    codec: structuredCodec,
    side: "initiator",
    maxPorts: maxPorts(),
    onPort(p, meta) {
      const m = meta as
        | { kind?: string; url: string; id: number; redirect?: RequestRedirect }
        | undefined;
      if (m?.kind === "body") return bodies.serve(p, m.id);
      if (m?.kind !== "outbound" || !outbound) return false;
      serveFetch(p, m.url, outbound, false, m.redirect);
      return true;
    },
  });
  const call = callsOver(await mux.openPort({ kind: "calls" }), handle, mux, bodies, {
    keepsStacks: true,
    caller: options.requests,
  });
  const fetch: Fetch = (target, req) =>
    isUpgrade(req)
      ? upgradeOver(mux, { kind: "upgrade", target }, req)
      : fetchOver(mux, { kind: "fetch", target }, req, true);
  // Closing the multiplexer rejects every call in flight, and every later one, with `reason`.
  return { call, fetch, close: (reason) => mux.close(reason) };
}

/**
 * The isolate's end: accepts the ports the host opens. Everything the isolate calls the host
 * for happens while serving a host call, so the calls port is open by then. `outbound` sends
 * a fetch to the host's `globalOutbound`.
 */
export function isolatePort(
  port: PortLike,
  handle: Handle,
  fetch: Fetch,
): { call: Call; outbound: (req: Request) => Promise<Response> } {
  let calls: Call | undefined;
  const bodies = new Bodies();
  const mux: PortMux = multiplexPort(messageTarget(port), {
    codec: structuredCodec,
    side: "responder",
    maxPorts: maxPorts(),
    onPort(p, meta) {
      const m = meta as
        | {
            kind?: string;
            target: FetchTarget;
            url: string;
            id: number;
            redirect?: RequestRedirect;
          }
        | undefined;
      if (m?.kind === "body") return bodies.serve(p, m.id);
      if (m?.kind === "fetch") {
        serveFetch(p, m.url, (r) => fetch(m.target, r), true, m.redirect);
        return true;
      }
      if (m?.kind === "upgrade") {
        serveUpgrade(p, m as unknown as UpgradeMeta, (r) => fetch(m.target, r));
        return true;
      }
      if (m?.kind !== "calls" || calls) return false;
      calls = callsOver(p, handle, mux, bodies, { keepsStacks: false });
      return true;
    },
  });
  return {
    call: (msg) => calls!(msg),
    outbound: (req) => fetchOver(mux, { kind: "outbound" }, req, false),
  };
}

/**
 * A fetch over a new port of `mux`; the URL rides in the meta (the HTTP/1.1 wire drops its scheme),
 * and so does the redirect mode Worker code reads (statewalker/cellb.dev#532).
 * The wire carries the bytes the host holds; Worker code reads the answer as workerd's Response
 * (statewalker/cellb.dev#530), its status text the reason phrase it was sent with, an empty one
 * too (statewalker/cellb.dev#274), and its body as `fromPort` reads it (`asSent`: as the far side
 * sent it, for the host, whose stub reads it as its caller's).
 */
async function fetchOver(
  mux: PortMux,
  meta: object,
  req: Request,
  asSent: boolean,
): Promise<Response> {
  const sent = hostRequest(req);
  return presentSentResponse(
    fromPort(
      await fetchOverDuplex(
        (input) =>
          (async function* () {
            yield* duplexOverPort(
              await mux.openPort({ ...meta, url: sent.url, redirect: redirectModeOf(req) }),
            )(input);
          })(),
        sent,
      ),
      asSent,
    ),
  );
}

/**
 * The header in which an answer tells the other side of a fetch port what its body is (`toPort`):
 * `length=<n>` where its length is known, `coded` when its bytes are encoded as its
 * `Content-Encoding` says. A Worker's own header whose name starts so crosses under the name
 * prefixed with `x-cellb-body-`, given back on the other side (`fromPort`).
 */
const BODY_HEADER = "x-cellb-body";

/**
 * `res` as it goes over a fetch port: its body's length where known, and the bytes of a body in a
 * coding workerd knows that was made with `encodeBody: "manual"`, or came in that coding and was
 * not read (`encodedSourceOf`), as they are (`BODY_HEADER`). On workerd such an answer keeps its
 * length and its encoded bytes as it crosses, and a server sends it on as it came
 * (statewalker/cellb.dev#574); the other side's `fromPort` reads it so.
 */
function toPort(res: Response): Response {
  const body = res.body;
  const entries = byteEntries(res.headers);
  const own = entries.some(([name]) => name.startsWith(BODY_HEADER));
  if ((!body && !own) || res.bodyUsed || body?.locked || res.status < 200 || res.status > 599)
    return res;
  const coding = body ? bodyCodingOf(hostGet(res.headers, "content-encoding")) : undefined;
  const coded =
    body && coding ? (encodesBodyManually(res) ? body : encodedSourceOf(body, coding)) : undefined;
  const sent = coded ?? body;
  const length = sent ? knownLength(sent).length : undefined;
  const said = [
    ...(length === undefined ? [] : [`length=${length}`]),
    ...(coded ? ["coded"] : []),
  ].join(";");
  if (!said && !own) return res;
  const headers = new NativeHeaders();
  for (const [name, value] of entries)
    headers.append(name.startsWith(BODY_HEADER) ? `${BODY_HEADER}-${name}` : name, value);
  if (said) headers.set(BODY_HEADER, said);
  return new NativeResponse(sent, { status: res.status, statusText: res.statusText, headers });
}

/**
 * An answer from a fetch port, read as `toPort` sent it: its body's length noted (body-length.ts),
 * its Worker's own headers under their names, and coded bytes read as the side that receives them
 * reads them: `asSent`, as the far side's answer made with `encodeBody: "manual"` (the host's stub
 * then reads it as its caller's, `crossedResponse`), else read decoded, with the bytes as they
 * came for a server that sends them on (an isolate's `fetch()` through its globalOutbound,
 * `decodedOnRead`).
 */
function fromPort(res: Response, asSent: boolean): Response {
  const said = res.headers.get(BODY_HEADER);
  const escaped = byteEntries(res.headers).filter(([name]) => name.startsWith(`${BODY_HEADER}-`));
  if (said === null && !escaped.length) return res;
  res.headers.delete(BODY_HEADER);
  for (const [name] of escaped) res.headers.delete(name);
  for (const [name, value] of escaped)
    res.headers.append(name.slice(BODY_HEADER.length + 1), value);
  const body = res.body;
  if (!body || said === null) return res;
  const parts = said.split(";");
  const length = Number(parts.find((p) => p.startsWith("length="))?.slice("length=".length));
  if (Number.isSafeInteger(length)) noteBodyLength(body, length);
  const coding = parts.includes("coded")
    ? bodyCodingOf(hostGet(res.headers, "content-encoding"))
    : undefined;
  if (!coding) return res;
  if (asSent) return withManualEncoding(res);
  return new NativeResponse(decodedOnRead(body, coding), {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

/**
 * Serves the fetch on port `p` (its URL and redirect mode from the meta) with `fetch`. An error
 * crosses with its own properties; with its stack only when `includeErrorStack`
 * (webrun-http-streams leaves it out of the error header by default). The isolate sets it, so the
 * host sees where loaded code threw; the host does not, so loaded code never sees the host's
 * frames and file paths.
 */
function serveFetch(
  p: MessageTarget,
  url: string,
  fetch: (req: Request) => Promise<Response>,
  includeErrorStack = false,
  redirect?: RequestRedirect,
) {
  serveDuplexOverPort(
    p,
    serveFetchOverDuplex(
      (req) =>
        withUrl(req, url)
          // The mode the sender's Worker code reads: a request delivered to the isolate arrived
          // ("manual"), so its stubs hand a redirect back to the caller's, which follows it
          // (statewalker/cellb.dev#532).
          .then((r) => fetch(withRedirectMode(presentRequest(r), redirect)))
          .then((r) => toPort(hostResponse(r)))
          .catch(throwOwn),
      { includeErrorStack },
    ),
  );
}

const isUpgrade = (req: Request) => req.headers.get("upgrade")?.toLowerCase() === "websocket";

interface UpgradeMeta {
  url: string;
  method: string;
  headers: [string, string][];
}
/**
 * Ports of an isolate's multiplexer open at once: the calls port, and one per fetch or upgrade
 * in flight (each closes when its exchange ends). `globalThis.__cellbMaxPorts` overrides it, as
 * for src/transport/port.ts.
 */
const maxPorts = () => (globalThis as { __cellbMaxPorts?: number }).__cellbMaxPorts ?? 4096;

/** The isolate's answer to an upgrade: the head of its response, or the error it threw. */
type UpgradeHead =
  | {
      status: number;
      statusText?: string;
      headers: [string, string][];
      body: ArrayBuffer | null;
      /** A 101's socket: the port of its client end, transferred. */
      socket?: MessagePort;
      /** A 101's frames that reached its client end before the hand-over. */
      frames?: Frame[];
    }
  | { error: unknown };

/** Statuses whose response has no body (`new Response(body, …)` refuses one). */
const nullBody = (status: number) => [101, 204, 205, 304].includes(status);

/**
 * A WebSocket upgrade over a port of its own, closed once the isolate's answer is in. A 101
 * becomes a Workers response whose `webSocket` is a client end over the socket's own port.
 */
async function upgradeOver(mux: PortMux, meta: object, req: Request): Promise<Response> {
  const p = await mux.openPort({
    ...meta,
    url: req.url,
    method: req.method,
    headers: byteEntries(req.headers),
  } satisfies UpgradeMeta);
  return new Promise((resolve, reject) => {
    // A port closed without an answer (the isolate refused it, or could not post one)
    // fails the upgrade rather than leaving it pending.
    const closed = getPortCloseSignal(p);
    const onClosed = () => {
      p.removeEventListener("message", onHead);
      reject(
        closed?.reason ?? new Error("cellb: the isolate closed the upgrade without an answer"),
      );
    };
    closed?.addEventListener("abort", onClosed, { once: true });
    const onHead = (e: MessageEvent) => {
      p.removeEventListener("message", onHead);
      closed?.removeEventListener("abort", onClosed);
      void p.close?.();
      try {
        const head = e.data as UpgradeHead;
        if ("error" in head) throw head.error;
        if (head.status === 101 && head.socket)
          return resolve(
            presentResponse(
              new CellsResponse(null, {
                status: 101,
                headers: head.headers,
                webSocket: new CfWebSocket(head.socket, head.frames),
              }),
            ),
          );
        resolve(
          presentSentResponse(
            new Response(nullBody(head.status) ? null : head.body, {
              status: head.status,
              statusText: head.statusText,
              headers: head.headers,
            }),
          ),
        );
      } catch (err) {
        reject(err);
      }
    };
    p.addEventListener("message", onHead);
    void p.start?.();
  });
}

/** Serves an upgrade on port `p`: a 101 hands over its client end's port; then `p` closes. */
function serveUpgrade(
  p: MessageTarget,
  meta: UpgradeMeta,
  fetch: (req: Request) => Promise<Response>,
) {
  // A browser drops `Upgrade` and `Sec-WebSocket-*` from `new Request()`: carried over here.
  const headers = new Headers(meta.headers);
  const req = incomingRequest(
    presentRequest(
      carryWebSocketHeaders(headers, new Request(meta.url, { method: meta.method, headers })),
    ),
  );
  const answer = (head: UpgradeHead, transfer: Transferable[] = []) => {
    try {
      // The multiplexer drops a message it cannot copy, so check before posting; a 101
      // head is not checked, since its socket port is transferred rather than copied.
      if (transfer.length === 0) cloneable(head);
      p.postMessage(head, transfer);
    } catch {
      // An error that cannot be copied (a function in its `cause`, say): its name and message.
      const e = (head as { error?: { name?: unknown; message?: unknown } }).error;
      p.postMessage({
        error: Object.assign(new Error(String(e?.message ?? e)), {
          name: String(e?.name ?? "Error"),
        }),
      } satisfies UpgradeHead);
    }
  };
  void (async () => {
    try {
      // The host's bytes of the answer: the UTF-8 of what Worker code set.
      const res = hostResponse(await fetch(req));
      const ws = (res as { webSocket?: CfWebSocket | null }).webSocket;
      if (res.status === 101 && ws) {
        const { port: socket, frames } = takeClientEnd(ws);
        answer({ status: 101, headers: [...res.headers], body: null, socket, frames }, [socket]);
      } else
        answer({
          status: res.status,
          statusText: res.statusText,
          headers: [...res.headers],
          body: nullBody(res.status) ? null : await res.arrayBuffer(),
        });
    } catch (error) {
      answer({ error });
    }
    void p.close?.();
  })();
}

/** Marks a Request, Response, Headers or ReadableStream in a message: `{ [WIRE]: kind, … }`. */
const WIRE = "\u0000cellb.wire";

// The realm's own classes, before the isolate entry replaces the globals with its subclasses
// (CellsRequest, CellsResponse): instances of either are instances of these.
const NativeRequest = globalThis.Request;
const NativeResponse = globalThis.Response;
const NativeHeaders = globalThis.Headers;
const NativeReadableStream = globalThis.ReadableStream;

/**
 * The bodies one side has sent and the other has not read yet, by id. The reader opens a port
 * `{ kind: "body", id }` on the multiplexer when it first pulls, and the body streams over it,
 * as a fetch's body does; a reader that drops the body unread sends `release {body}` instead.
 */
class Bodies {
  #last = 0;
  #streams = new Map<number, ReadableStream>();
  add(stream: ReadableStream): number {
    this.#streams.set(++this.#last, stream);
    return this.#last;
  }
  /** The last id handed out, for `releaseSince`. */
  mark(): number {
    return this.#last;
  }
  /** Releases the bodies added after `mark` (a message that could not be sent). */
  releaseSince(mark: number): void {
    for (let id = mark + 1; id <= this.#last; id++) this.release(id);
  }
  release(id: number): void {
    const stream = this.#streams.get(id);
    this.#streams.delete(id);
    void stream?.cancel().catch(() => {});
  }
  /** Serves body `id` on port `p`; false (the port is refused) if there is no such body. */
  serve(p: MessageTarget, id: number): boolean {
    const stream = this.#streams.get(id);
    if (!stream) return false;
    this.#streams.delete(id);
    const encoder = new TextEncoder();
    serveDuplexOverPort(p, async function* () {
      // A reader, not `for await`: not every engine iterates a ReadableStream (Safari).
      const reader = stream.getReader();
      try {
        for (;;) {
          const { done, value: chunk } = await reader.read();
          if (done) return;
          yield typeof chunk === "string"
            ? encoder.encode(chunk)
            : ArrayBuffer.isView(chunk)
              ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
              : new Uint8Array(chunk as ArrayBuffer);
        }
      } finally {
        // The reader stopped early (the port was abandoned): the stream is cancelled.
        void reader.cancel().catch(() => {});
      }
    });
    return true;
  }
}

/**
 * A Request, Response, Headers or ReadableStream as a message can carry it (workerd's RPC passes
 * them; a port cannot clone them): its head copied, its body registered in `bodies` to stream
 * when read. Anything else is returned as it is.
 */
function toWire(v: unknown, bodies: Bodies): unknown {
  // The bytes the host holds, whichever class presents them (fetch-text.ts); Headers Worker code
  // cannot change stay so (workerd keeps their guard, statewalker/cellb.dev#274).
  if (v instanceof NativeHeaders)
    return {
      [WIRE]: "headers",
      entries: byteEntries(v),
      ...(isImmutableHeaders(v) ? { immutable: true } : {}),
    };
  if (v instanceof NativeReadableStream)
    return { [WIRE]: "stream", body: bodies.add(v), ...knownLength(v) };
  if (v instanceof NativeResponse) {
    if ((v as { webSocket?: unknown }).webSocket)
      throw new DOMException(
        "A WebSocket response cannot be passed in an RPC call; return it from fetch().",
        "DataCloneError",
      );
    // As workerd serializes one: its status text if it has one (an empty one too), no URL; a
    // Fetcher's answer to a stub's fetch() also its URL and redirect (`fetchAnswers`), and its
    // headers stay immutable, as the caller's own Fetcher would give it on workerd.
    const res = hostResponse(v);
    const fetched = fetchAnswers.has(v);
    return {
      [WIRE]: "response",
      status: res.status,
      statusText: res.statusText,
      ...(res.statusText === "" && hasStatusText(v) ? { emptyStatusText: true } : {}),
      headers: [...res.headers],
      body: res.body ? bodies.add(res.body) : null,
      ...(res.body ? knownLength(res.body) : {}),
      // Made with `encodeBody: "manual"`, which workerd's serialization keeps
      // (statewalker/cellb.dev#574).
      ...(encodesBodyManually(res) ? { manual: true } : {}),
      ...(fetched ? { url: v.url, redirected: v.redirected, immutable: true } : {}),
    };
  }
  if (v instanceof NativeRequest) {
    const req = hostRequest(v);
    return {
      [WIRE]: "request",
      url: req.url,
      method: req.method,
      headers: [...req.headers],
      redirect: hostRedirectOf(v),
      // The mode Worker code reads (an incoming request's "manual", statewalker/cellb.dev#532).
      mode: redirectModeOf(v),
      body: req.body ? bodies.add(req.body) : null,
    };
  }
  return v;
}

/**
 * The answers of a Fetcher's fetch() called through a stub of the other side's (a service binding
 * or `ctx.exports` given to a loaded Worker): on workerd the caller's isolate runs that Fetcher's
 * fetch() itself, so its answer keeps its URL and redirect (statewalker/cellb.dev#532).
 */
const fetchAnswers = new WeakSet<Response>();

/** `r`, marked as a Fetcher's answer if it is one to `m`, a stub's fetch() call. */
function asFetchAnswer(m: { type?: string; path?: string[] }, r: unknown): unknown {
  if (m.type === "ref" && m.path?.at(-1) === "fetch" && r instanceof NativeResponse)
    if (isFetcherAnswer(r)) fetchAnswers.add(r);
  return r;
}

/** A body's length where it is known (body-length.ts): the other side's server frames with it. */
function knownLength(body: ReadableStream): { length?: number } {
  const length = bodyLength(body);
  return length !== undefined && length >= 0 ? { length } : {};
}

/** Releases a body that was never read, once its stream is collected. */
const unread = new FinalizationRegistry<() => void>((release) => release());

/**
 * The other side's body `id` as a stream: the first pull opens its port, so a body nobody
 * reads costs nothing but its release.
 */
function remoteBody(mux: PortMux, id: number, release: (id: number) => void): ReadableStream {
  let chunks: AsyncIterator<Uint8Array> | undefined;
  const token = {};
  const stream = new NativeReadableStream<Uint8Array>({
    async pull(controller) {
      if (!chunks) {
        unread.unregister(token);
        const port = await mux.openPort({ kind: "body", id });
        chunks = duplexOverPort(port)([])[Symbol.asyncIterator]();
      }
      const { done, value } = await chunks.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel(reason) {
      if (chunks) await chunks.return?.(reason);
      else {
        unread.unregister(token);
        release(id);
      }
    },
  });
  unread.register(stream, () => release(id), token);
  return stream;
}

/** Statuses whose Response has no body. */
const NULL_BODY = [101, 103, 204, 205, 304];

/** The value `toWire` described, rebuilt; its body streams from the other side when read. */
function fromWire(v: any, mux: PortMux, release: (id: number) => void): unknown {
  const body = (id: number | null) => (id === null ? null : remoteBody(mux, id, release));
  switch (v[WIRE]) {
    // Worker code reads them as workerd's (statewalker/cellb.dev#530).
    case "headers": {
      const headers = presentHeaders(new Headers(v.entries));
      return v.immutable ? immutableHeaders(headers) : headers;
    }
    case "stream": {
      const stream = body(v.body);
      if (v.length !== undefined) noteBodyLength(stream, v.length);
      return stream;
    }
    case "response": {
      // `Response.error()` (status 0) is rebuilt as one.
      if (v.status === 0) {
        if (v.body !== null) release(v.body);
        return presentResponse(NativeResponse.error());
      }
      // The constructor takes statuses 200-599 only: another one (a 1xx) comes back as a response
      // with no body that still reports its status.
      const constructible = v.status >= 200 && v.status <= 599;
      const noBody = !constructible || NULL_BODY.includes(v.status);
      if (noBody && v.body !== null) release(v.body);
      const res = new Response(noBody ? null : body(v.body), {
        status: constructible ? v.status : 200,
        statusText: v.statusText,
        headers: v.headers,
      });
      if (!constructible) {
        Object.defineProperty(res, "status", { value: v.status, enumerable: true });
        Object.defineProperty(res, "ok", { value: false, enumerable: true });
      } else if (!noBody && v.length !== undefined) noteBodyLength(res.body, v.length);
      if (typeof v.url === "string")
        Object.defineProperty(res, "url", { value: v.url, enumerable: true, configurable: true });
      if (v.redirected)
        Object.defineProperty(res, "redirected", {
          value: true,
          enumerable: true,
          configurable: true,
        });
      presentResponse(res);
      if (v.manual) withManualEncoding(res);
      if (v.immutable) immutableHeaders(res.headers);
      return v.emptyStatusText ? withStatusText(res, "") : res;
    }
    case "request":
      return withRedirectMode(
        presentRequest(
          new Request(v.url, {
            method: v.method,
            headers: v.headers,
            redirect: v.redirect,
            body: body(v.body),
            duplex: "half",
          } as RequestInit),
        ),
        v.mode,
      );
  }
  return v;
}

/** Marks a value passed by reference in a message: `{ [REF]: id }`. */
const REF = "\u0000cellb.ref";
/** Beside REF: the value is a class handle (`ctx.exports.X(...)`, a loader's class). */
const CLASS_REF = "\u0000cellb.class";
/** A class handle the other side passed in, going back: `{ [BACK]: id }`, its own value again. */
const BACK = "\u0000cellb.back";
/** On a class handle of the other side's: its port's token and id there. */
const HOME = Symbol.for("cellb.class-home");
/** On a class handle of the other side's: the stub that holds its id until it is collected. */
const HELD = Symbol.for("cellb.class-held");

/**
 * The calls of one port, with values passed by reference: each side keeps the values it
 * passed (by id, and how many ids hold each); the other side calls them through stubs. A
 * stub's `Symbol.dispose` (or its garbage collection) releases its id; the last release of a
 * value runs the value's own `Symbol.dispose`, as workerd does for an `RpcTarget`. A call
 * returns an RpcPromise: calls on it go to the other side at once, naming its answer. What a
 * call throws reaches its caller of its kind (`thrownAcross`), with the other side's stack where
 * `keepsStacks`; a Fetcher's `fetch` the other side calls reads `caller`, that side's request
 * policy (`pipeTo`).
 */
function callsOver(
  port: MessageTarget,
  handle: Handle,
  mux: PortMux,
  bodies: Bodies,
  sides: { keepsStacks: boolean; caller?: RedirectPolicy },
): Call {
  const values = new Map<number, any>();
  const answers = new Map<number, unknown>();
  let lastAnswer = 0;
  const holders = new Map<unknown, number>();
  let lastId = 0;
  // This port's own: a class handle that came from the other side goes back as its own value.
  const token = {};
  const encode = (v: unknown) => {
    const mark = bodies.mark();
    try {
      return cloneable(
        cross(
          v,
          (x) => {
            const home = (x as Record<symbol, { token: object; id: number } | undefined>)[HOME];
            if (home?.token === token) return { [BACK]: home.id };
            values.set(++lastId, x);
            holders.set(x, (holders.get(x) ?? 0) + 1);
            // A class handle stays one on the other side (a facet's class): its facets run here.
            return isClassHandle(x) ? { [REF]: lastId, [CLASS_REF]: 1 } : { [REF]: lastId };
          },
          (x) => toWire(x, bodies), // Requests, Responses, Headers, streams; the port copies the rest
        ),
      );
    } catch (e) {
      bodies.releaseSince(mark); // the message is not sent: nobody will read its bodies
      throw e;
    }
  };
  const release = (id: number) => {
    const v = values.get(id);
    if (!values.delete(id)) return;
    const n = (holders.get(v) ?? 1) - 1;
    if (n) holders.set(v, n);
    else {
      holders.delete(v);
      v[Symbol.dispose]?.();
    }
  };
  const send = (msg: object) => callPort(port, msg, { timeout: NO_TIMEOUT }).catch(() => {});
  // Stubs of one id held here: `dup()` makes another, and the id is released (and the other
  // side's value with it, once no other id holds it) when the last of them is disposed or
  // collected.
  const local = new Map<number, number>();
  const drop = (id: number) => {
    const n = (local.get(id) ?? 1) - 1;
    if (n) local.set(id, n);
    else {
      local.delete(id);
      send({ type: "release", id });
    }
  };
  const collected = new FinalizationRegistry<number>(drop);
  const stubOf = (id: number) => {
    local.set(id, (local.get(id) ?? 0) + 1);
    let disposed = false;
    const live = () => {
      if (disposed) throw new Error("A stub was used after it was disposed.");
    };
    const invoke = (path: string[], args: unknown[]) => {
      live();
      return call({ type: "ref", id, path, args });
    };
    const stub: any = new Proxy(() => {}, {
      apply: (_t, _this, args) => invoke([], args),
      get(_t, prop) {
        if (prop === STUB) return true;
        if (prop === Symbol.dispose)
          return () => {
            if (disposed) return;
            disposed = true;
            collected.unregister(stub);
            drop(id);
          };
        if (prop === "then" || typeof prop === "symbol") return undefined;
        // workerd's `stub.dup()`: another stub of the same value, disposed on its own.
        if (prop === "dup")
          return () => {
            live();
            return stubOf(id);
          };
        return (...args: unknown[]) => invoke([prop], args);
      },
    });
    collected.register(stub, id, stub);
    return stub;
  };
  /**
   * A class handle of the other side's: a facet started from it runs there (`{ remote }`); passed
   * back, it is that side's own handle again.
   */
  const classHandleOf = (id: number): ClassHandle => {
    const handle: ClassHandle & Record<symbol, unknown> = {
      __cellsClassHandle: true,
      resolve: async () => ({ remote: handle }),
      [HOME]: { token, id },
      [HELD]: stubOf(id),
    };
    return handle;
  };
  // Messages arrive as fresh copies: stubs replace the markers in place.
  const decode = (v: any): any => {
    if (Array.isArray(v)) for (let i = 0; i < v.length; i++) v[i] = decode(v[i]);
    else if (v && Object.getPrototypeOf(v) === Object.prototype) {
      if (typeof v[WIRE] === "string")
        return fromWire(v, mux, (body) => send({ type: "release", body }));
      if (typeof v[BACK] === "number") {
        const own = values.get(v[BACK]);
        if (own === undefined) throw new Error("A stub was used after it was disposed.");
        return own;
      }
      if (typeof v[REF] === "number") return v[CLASS_REF] ? classHandleOf(v[REF]) : stubOf(v[REF]);
      for (const k of Object.keys(v)) v[k] = decode(v[k]);
    }
    return v;
  };
  const run = (m: any): unknown => {
    if (m.type !== "ref") return handle(m);
    if (m.on !== undefined) return pipeTo(answers.get(m.on), m.path, m.args, sides.caller);
    const v = values.get(m.id);
    if (v === undefined) throw new Error("A stub was used after it was disposed.");
    return pipeTo(v, m.path, m.args, sides.caller);
  };
  // The answer is kept as the message arrives: a pipelined call on it may arrive before it
  // settles.
  const serve = async (m: any) => {
    if (m.type === "release") {
      if (m.body !== undefined) bodies.release(m.body);
      else if (m.answer === undefined) release(m.id);
      else answers.delete(m.answer);
      return;
    }
    let r: unknown;
    try {
      r = run(m);
    } catch (e) {
      r = Promise.reject(e);
    }
    answers.set(m.answer, r);
    return r;
  };
  listenPort(port, (msg) => {
    const m = decode(msg);
    return serve(m)
      .then((r) => encode(asFetchAnswer(m, r)))
      .catch(thrownAcross);
  });
  const call: Call = (msg) => {
    const answer = ++lastAnswer;
    const result = (async () =>
      decode(
        await callPort(port, encode({ ...msg, answer }), { timeout: NO_TIMEOUT }).catch((e) => {
          throw caughtAcross(e, sides.keepsStacks);
        }),
      ))();
    // Calls on the answer sent before now are ahead of this release on the port.
    const done = () => send({ type: "release", answer });
    result.then(done, done);
    return rpcPromise(result, (path, args) => call({ type: "ref", on: answer, path, args }));
  };
  return call;
}

/** The key that marks what a served call threw as an error of a kind (`thrownAcross`). */
const THROWN = "__cellsThrown";

/**
 * What crosses for what a served call threw: an error as webrun-rpc carries an object (its
 * message, stack and own enumerable properties, so `code` and `remote` cross), with its name and
 * whether it is a DOMException, so the caller makes it again of its kind (`caughtAcross`): a
 * TypeError stays one. The error itself is left as it is; any other value crosses as it is.
 */
function thrownAcross(e: unknown): never {
  if (isDomException(e) || isNativeError(e))
    throw {
      ...e,
      message: e.message,
      stack: e.stack,
      name: e.name,
      [THROWN]: isDomException(e) ? "DOMException" : "Error",
    };
  throw e;
}

/**
 * The error a call's caller gets for what `thrownAcross` sent (webrun-rpc gives it as an `Error`
 * holding those properties): of its kind again (an Error, a TypeError, a RangeError..., a
 * DOMException), its name inherited unless it is no kind's, and its own properties. Its stack is
 * the other side's where `keepStack` (the host sees where loaded code threw); else a fresh one,
 * so loaded code never sees the host's frames and file paths. Anything else is as it came (a
 * port's closing reason).
 */
function caughtAcross(e: unknown, keepStack: boolean): unknown {
  const kind = (e as Record<string, unknown> | null)?.[THROWN];
  if (kind !== "Error" && kind !== "DOMException") return e;
  const { [THROWN]: _, message, stack, name, ...own } = e as Record<string, unknown>;
  const text = typeof message === "string" ? message : String(message ?? "");
  const props = Object.entries(own);
  if (kind === "DOMException")
    return domExceptionOf(String(name), text, keepStack ? { value: stack } : undefined, props);
  const known = ERROR_KINDS.find((k) => k === name);
  const out = fromEnhancedParts({ kind: known, name, message: text, props }, false);
  if (keepStack)
    Object.defineProperty(out, "stack", {
      value: stack,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  return out;
}

/** Errors cross with their own properties (so `code` does); `name` is inherited, so copy it. */
function throwOwn(e: unknown): never {
  if (e && typeof e === "object")
    Object.defineProperty(e, "name", { value: (e as Error).name, enumerable: true });
  throw e;
}

/**
 * Throws `DataCloneError` for a value the port cannot carry: the multiplexer drops a message
 * it fails to post, and the call would wait forever.
 */
function cloneable<T>(value: T): T {
  structuredClone(value);
  return value;
}

/** A worker_threads Worker is an EventEmitter; MessagePorts and Dedicated Workers are targets. */
function messageTarget(port: PortLike): MessageTarget {
  if (port.addEventListener) return port as MessageTarget;
  const on = port.on!.bind(port);
  const listeners = new Map<unknown, (data: unknown) => void>();
  return {
    postMessage: (msg, transfer) => port.postMessage(msg, transfer),
    addEventListener(_type, fn) {
      const listener = (data: unknown) => void fn({ data } as MessageEvent);
      listeners.set(fn, listener);
      on("message", listener);
    },
    removeEventListener(_type, fn) {
      port.off?.("message", listeners.get(fn)!);
      listeners.delete(fn);
    },
  };
}
