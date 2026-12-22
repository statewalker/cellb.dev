import { ServerWebSocket, WsCloseEvent } from "@statewalker/webrun-http-browser/sw";
import {
  adoptInstance,
  currentWorkerDispatch,
  dispatchInternally,
  ErrorEventClass,
  guardPrototype,
  uncaughtMessage,
  type WorkerDispatch,
  workerDispatchOf,
  workerDispatchThatMade,
} from "../core/dispatch-exceptions.js";
import { cloneValue } from "../core/error-serialization.js";
import { currentIoContext, type IoContext, inIoContext } from "../core/io-context.js";
import {
  internalError,
  refusedUrlNow,
  type WorkerNetwork,
  workerNetwork,
} from "../core/network.js";
import type { Attributes } from "../telemetry/otlp.js";
import type { InvocationEnd } from "../telemetry/tracer.js";
import { noteBodyLength, noteInitLength, WHOLE } from "./body-length.js";
import {
  byteSize,
  type CloseRules,
  checkClose,
  DEFAULT_CLOSE_RULES,
  type Frame,
} from "./frames.js";

/** workerd's reason when a socket's peer went away without a close frame (close 1006). */
export const DISCONNECTED = "WebSocket disconnected without sending Close frame.";

/**
 * The largest message workerd's read loop takes from the network (`WEBSOCKET_MAX_MESSAGE_SIZE`,
 * web-socket.c++), and with `increase_websocket_message_size`.
 */
export const WEBSOCKET_MAX_MESSAGE_SIZE = 32 * 1024 * 1024;
export const LARGE_WEBSOCKET_MAX_MESSAGE_SIZE = 128 * 1024 * 1024;

/** How workerd's error of a socket that refused a frame from the network begins. */
const PROTOCOL_ERROR = "WebSocket protocol error; ";

/**
 * The message of workerd's error for a frame a socket fed from the network refused (kj-http's
 * `sendCloseDueToError`: the close frame's code and reason).
 */
export function webSocketProtocolError(code: number, description: string): string {
  return `${PROTOCOL_ERROR}protocolError.statusCode = ${code}; protocolError.description = ${description}`;
}

/** workerd's TypeError for `send()` (and, on a `new WebSocket()`, while CONNECTING). */
const NOT_ACCEPTED =
  "You must call one of accept() or state.acceptWebSocket() on this WebSocket before sending messages.";

/** The host's own `CloseEvent` (browsers), or none (Node 22). */
const HostCloseEvent = (globalThis as unknown as { CloseEvent?: typeof WsCloseEvent }).CloseEvent;

/** A `close` event as the ends dispatch it: the host's `CloseEvent` where there is one. */
const newCloseEvent = (init: { code: number; reason: string; wasClean: boolean }): Event =>
  HostCloseEvent ? new HostCloseEvent("close", init) : new WsCloseEvent("close", init);

/** Lone surrogates replaced with U+FFFD: a WebIDL USVString. */
const toUSVString = (s: string): string =>
  (s as { toWellFormed?: () => string }).toWellFormed?.() ??
  s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");

/**
 * The `CloseEvent` global of Worker code, as workerd's: `reason` is a USVString (lone surrogates
 * become U+FFFD), and Node, which has no `CloseEvent`, gets one. The close events the sockets
 * dispatch (the host's, or webrun's in Node) are instances of it.
 */
export const WorkersCloseEvent = (() => {
  const Base = HostCloseEvent ?? WsCloseEvent;
  class CloseEvent extends Base {
    constructor(type: string, init: { code?: number; reason?: string; wasClean?: boolean } = {}) {
      const reason = init.reason === undefined ? undefined : toUSVString(String(init.reason));
      super(type, { ...init, reason });
    }
    static [Symbol.hasInstance](v: unknown): boolean {
      return v instanceof Base || v instanceof WsCloseEvent;
    }
  }
  return CloseEvent;
})();

type HandlerType = "open" | "message" | "close" | "error";
type Handler = ((event: Event) => unknown) | object | null;

/**
 * Server ends of this realm that a client may be waiting on, not yet closed: the accepted ones,
 * and those whose client end was handed over (see `CfWebSocket.goAway`).
 */
const serverEnds = new Set<CfWebSocket>();

/** How the session of an end accepted with `accept()` ended (`EndSession`). */
type SessionEnding = "closed" | "disconnected" | "failed";

/**
 * The session of an end accepted with `accept()` (not hibernatable), which the request whose
 * 101 answer carries its peer lasts for, as workerd's `couple()` (api/web-socket.c++) waits
 * for both directions: it ends when the end is CLOSED, `failed` when a `message` listener
 * failed it (workerd's `dispatchFailed`), `disconnected` when it closed without a close
 * handshake (its peer, or the client behind it, went away).
 */
interface EndSession {
  /** The I/O context of the request that accepted the end. */
  readonly io: IoContext | undefined;
  failed: boolean;
  disconnected: boolean;
  ended?: SessionEnding;
  readonly waiters: ((how: SessionEnding) => void)[];
}

const endSessions = new WeakMap<CfWebSocket, EndSession>();

/** How a request answered with a WebSocket ends, as workerd's trace reports it. */
export type AnsweredSessionOutcome = "ok" | "exception" | "responseStreamDisconnected";

/**
 * How the WebSocket session a 101 answer starts ends, for the request that answered (workerd's
 * `couple()` in api/web-socket.c++, whose failure reaches the request handler): `ok` once the
 * end the answer's WebSocket is the peer of (accepted with `accept()`) closed, `exception` once a
 * `message` listener of that end failed it, when the request that answered (`io`) accepted it,
 * and `responseStreamDisconnected` when the session ended without a close: the client went
 * away, or the end another request accepted (an object's, answered through a stub) failed.
 * Undefined when the answer carries no such end (a hibernatable one, one never accepted, one
 * that crossed from another realm): that request ends when it answers.
 */
export function answeredSession(
  res: Response,
  io: IoContext | undefined,
): Promise<AnsweredSessionOutcome> | undefined {
  const client = (res as { webSocket?: unknown }).webSocket;
  if (res.status !== 101 || !(client instanceof CfWebSocket)) return undefined;
  const server = client.peer;
  const session = server && endSessions.get(server);
  if (!session) return undefined;
  // Where the request that accepted it is not known (no async context carried it there), it is
  // taken for the one that answered, which accepts its own end most of the time.
  const own = session.io === undefined || session.io === io;
  const outcome = (how: SessionEnding): AnsweredSessionOutcome =>
    how === "closed" ? "ok" : how === "failed" && own ? "exception" : "responseStreamDisconnected";
  if (session.ended) return Promise.resolve(outcome(session.ended));
  return new Promise((resolve) => session.waiters.push((how) => resolve(outcome(how))));
}

/** The exception of a request whose own WebSocket end a listener failed (a DISCONNECTED pipe). */
const CONNECTION_LOST = { name: "Error", message: "Network connection lost." };

/**
 * What the trace of a request that answered `res` reports, as workerd's (worker-entrypoint.c++):
 * its status; for a WebSocket answer none (workerd records the status of `send()` alone, never
 * of `acceptWebSocket()`), and the promise of how the request ends with the session it started
 * (`answeredSession`): `exception` reports the pipe's "Network connection lost." as the
 * request's uncaught exception. `io`: the I/O context of the request that answered.
 */
export function answerOutcome(
  res: Response,
  root: Attributes,
  io: IoContext | undefined,
): Promise<InvocationEnd> | undefined {
  if (res.status !== 101 || !(res as { webSocket?: unknown }).webSocket) {
    root.push("http.response.status_code", res.status);
    return undefined;
  }
  return answeredSession(res, io)?.then((outcome) =>
    outcome === "exception" ? { outcome, error: CONNECTION_LOST } : { outcome },
  );
}

/**
 * Calls `fn` once the session of `end` (accepted with `accept()`) is over, and says so; false,
 * calling nothing, for an end this copy of the module does not track (a hibernatable one, one
 * of a bundle's own copy).
 */
export function whenSessionEnds(end: object, fn: () => void): boolean {
  const session = endSessions.get(end as CfWebSocket);
  if (!session) return false;
  if (session.ended) fn();
  else session.waiters.push(() => fn());
  return true;
}
/**
 * Drops an end's connection if it is the Worker of `dispatch`'s: the one whose code accepted it,
 * or made it and handed its peer over without accepting it (`CfWebSocket.#drop`, which reads its
 * private state).
 */
let dropEnd: (end: CfWebSocket, dispatch: WorkerDispatch) => void;

/** What `ServerWebSocket` keeps of the frames that reached an end before `accept()`. */
type QueueOf = { _queue: Frame[] };

/**
 * Cloudflare Workers' server-side WebSocket (one end of a WebSocketPair), on
 * webrun-http-browser's `ServerWebSocket` and its frames, with workerd's semantics:
 *
 * - events only after `accept()` (frames that arrive earlier wait), and `send()` before it
 *   throws a TypeError;
 * - `send(Blob)` sends the Blob's bytes as a binary message, in order with the other sends;
 * - the `onopen`/`onmessage`/`onclose`/`onerror` attributes are event handlers: `null` by
 *   default, a non-object value set is `null`, and the handler runs where it was first set among
 *   the listeners;
 * - `close()` with no code sends 1005 and waits for the echo however long; the codes Worker code
 *   may send and the reason's length follow the project's flags (`closeRules`, workerd's); messages
 *   in flight when `close()` was called still arrive;
 * - the heartbeat watch starts with the client's first ping and keeps that period: a pair's ends
 *   used in one realm never ping, and a tab that closes turns hidden (announcing a longer period)
 *   on its way out;
 * - attachments, `peer`, `hibernatable`, and `goAway` for the server ends of this realm.
 *
 * Hibernation (`ctx.acceptWebSocket`) is a later prototype.
 */
export class CfWebSocket extends ServerWebSocket {
  static readonly READY_STATE_CONNECTING = 0;
  static readonly READY_STATE_OPEN = 1;
  static readonly READY_STATE_CLOSING = 2;
  static readonly READY_STATE_CLOSED = 3;
  extensions: string | null = null;
  #attachment: unknown;
  /** Sends waiting behind a Blob that is still being read, so that order is kept. */
  #chain?: Promise<void>;
  /** `close()` was called behind such sends: it goes out after them. */
  #closeQueued = false;
  #halfOpen = false;
  /** Half-open: the peer's close frame came, this end has not replied yet. */
  #peerClosed = false;
  /** The close codes and reasons `close()` takes: the project's flags (`webSocketPairClass`). */
  closeRules: CloseRules = DEFAULT_CLOSE_RULES;
  /**
   * The project's `web_socket_auto_reply_to_close` (`webSocketPairClass`; on by date from
   * 2026-04-07): whether an end that `accept()` gives no `allowHalfOpen` replies to a close frame
   * by itself. Without it the end is half-open, as workerd's are without the flag.
   */
  autoReplyToClose = true;
  /** The project's `enhanced_error_serialization`: how the attachment's errors are copied. */
  enhancedErrors = false;
  /**
   * The largest message this end takes from the network, with the project's
   * `increase_websocket_message_size` (`webSocketPairClass`): a host that bridges the end to a
   * network socket refuses a bigger one there, and fails the end (`webSocketProtocolError`).
   */
  maxMessageSize = WEBSOCKET_MAX_MESSAGE_SIZE;

  /** `queued`: frames the end received before `port` reached it, delivered first (a 101's). */
  constructor(port: MessagePort, queued: Frame[] = []) {
    super(port, {
      watch: "first-ping",
      heartbeatPeriod: "first",
      deliverWhileClosing: true,
      defaultCloseCode: 1005,
      closeTimeoutMs: Number.POSITIVE_INFINITY,
    });
    // workerd's server ends have no url or subprotocol of their own.
    Object.defineProperty(this, "url", { value: null, writable: true, configurable: true });
    Object.defineProperty(this, "protocol", { value: null, writable: true, configurable: true });
    // Ahead of anything from the port, which reaches this end in a later task.
    if (queued.length) (this as unknown as QueueOf)._queue.unshift(...queued);
    // Its listeners' exceptions are the Worker's whose code made it (core/dispatch-exceptions.ts).
    adoptInstance(this);
  }

  /** The other end of the WebSocketPair (the runtime checks how the server end was accepted). */
  peer?: CfWebSocket;
  /** Accepted through ctx.acceptWebSocket() (hibernatable) rather than accept(). */
  hibernatable = false;

  /**
   * workerd's half-open mode, `accept({ allowHalfOpen: true })`: a close frame from the peer is
   * not echoed. The end is CLOSING in its `close` event and may still send; its own `close()` then
   * sends the reply. Without `allowHalfOpen` (JSG's truthiness of any other value) the end replies
   * by itself and is CLOSED in its `close` event: as `web_socket_auto_reply_to_close` says
   * (`autoReplyToClose`), which picks half-open when off.
   */
  override accept(options?: { allowHalfOpen?: unknown }): void {
    if (this.accepted) return;
    const halfOpen = options?.allowHalfOpen;
    this.#halfOpen = halfOpen === undefined ? !this.autoReplyToClose : !!halfOpen;
    try {
      super.accept();
    } catch {
      throw new TypeError("This WebSocket end was handed to a client; it cannot be accepted.");
    }
    // Its events run in the request that accepted it, as workerd binds an accepted WebSocket to
    // the current IoContext (core/io-context.ts), not where its frames come from.
    this.#io = { context: currentIoContext() };
    this.#acceptedBy = currentWorkerDispatch();
    serverEnds.add(this);
    // A hibernatable end (`ctx.acceptWebSocket()`, which marks it first) outlives its request.
    if (!this.hibernatable)
      endSessions.set(this, {
        io: this.#io.context,
        failed: false,
        disconnected: false,
        waiters: [],
      });
  }

  /** The Worker whose code accepted this end (none: the host's code did). */
  #acceptedBy?: WorkerDispatch;

  /** The I/O context of the request that accepted this end with `accept()`. */
  #io?: { context: IoContext | undefined };

  /** `run` in the I/O context of the request that accepted this end (as it is, if none did). */
  #inOwnIoContext<R>(run: () => R): R {
    return this.#io ? inIoContext(this.#io.context, run) : run();
  }

  /**
   * As workerd: an end not accepted yet refuses to send (TypeError); a Blob is sent as a binary
   * message of its bytes, counted in `bufferedAmount` at once and sent in the order of the
   * `send()` calls around it.
   */
  override send(data: string | ArrayBuffer | ArrayBufferView | Blob): void {
    // workerd: once the end failed or its peer went away (not after its own close()), what is
    // sent is dropped, and still counted in `bufferedAmount`.
    if (this.#released && !this.#closeCalled) {
      (this as unknown as { _discarded: number })._discarded +=
        typeof Blob !== "undefined" && data instanceof Blob
          ? data.size
          : data instanceof ArrayBuffer || ArrayBuffer.isView(data)
            ? data.byteLength
            : byteSize(String(data));
      return;
    }
    // Half-open, an end that has the peer's close but has not replied may still send (workerd
    // refuses only once this end's own close is queued).
    if ((this.readyState !== 1 && !this.#peerClosed) || this.#closeQueued)
      throw new TypeError("Can't call WebSocket send() after close().");
    if (!this.accepted) throw new TypeError(NOT_ACCEPTED);
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      const blob = data;
      this._reserve(blob.size);
      this.#enqueue(async () => this._sendData(await blob.arrayBuffer(), true));
      return;
    }
    if (!this.#chain) {
      super.send(data as string | ArrayBuffer | ArrayBufferView);
      return;
    }
    // Behind a Blob still being read: copied now, as send() must not see later changes.
    const payload = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice().buffer
      : data instanceof ArrayBuffer
        ? data.slice(0)
        : String(data);
    this.#enqueue(async () => this._sendData(payload));
  }

  /**
   * As workerd: the code and reason are checked first, then an end that is not closing and not
   * accepted refuses (the TypeError `send()` gives).
   */
  override close(code?: number, reason?: string): void {
    checkClose(code, reason, this.closeRules);
    if (!this.accepted && this.readyState === 1) throw new TypeError(NOT_ACCEPTED);
    this.#closeCalled = true;
    if (this.#peerClosed && this.readyState === 2) {
      // Half-open: the peer's close event was dispatched; this is the reply, and the end is done
      // (CLOSED at once, as workerd's), after the Blobs still being read.
      this._state = 3;
      if (!this.#chain) {
        this.#reply(code, reason);
        return;
      }
      this.#closeQueued = true;
      this.#enqueue(async () => {
        this.#closeQueued = false;
        this.#reply(code, reason);
      });
      return;
    }
    if (!this.#chain || this.readyState !== 1) {
      super.close(code, reason);
      return;
    }
    // After the Blobs still being read, which were sent before it.
    this.#closeQueued = true;
    this.#enqueue(async () => {
      this.#closeQueued = false;
      super.close(code, reason);
    });
  }

  /** The half-open end's reply to the peer's close frame; its port is released after it. */
  #reply(code: number | undefined, reason: string | undefined): void {
    this.#peerClosed = false;
    this._post({ t: "c", code: code ?? 1005, reason: reason ?? "" });
    this._onClosed();
    const port = this._port;
    if (port) {
      port.onmessage = null;
      try {
        port.close();
      } catch {}
    }
    this._wakeDrainWaiters();
  }

  protected override _onCloseFrame(code: number, reason: string): void {
    // The peer's end went away without a close frame (its listener failed it, `#fail`): closed
    // with 1006 and no reply, as workerd reports a disconnect. A host that bridges this end to a
    // network socket says so with workerd's error when the socket refused a frame: the end
    // fails with it, as workerd's read loop does.
    if (code === 1006) {
      if (reason.startsWith(PROTOCOL_ERROR)) {
        this.#fail(new Error(reason));
        return;
      }
      this.#released = true;
      this._finish(1006, reason, false);
      return;
    }
    if (!this.#halfOpen || this.readyState !== 1) {
      super._onCloseFrame(code, reason);
      return;
    }
    this._state = 2;
    this.#peerClosed = true;
    this.#dispatchReportOnly(() =>
      this.dispatchEvent(newCloseEvent({ code, reason, wasClean: true })),
    );
  }

  /** `close()` was called (send() then throws, whatever happened since). */
  #closeCalled = false;
  /** workerd's `outgoingAborted` or released end: send() drops what it is given. */
  #released = false;
  /** The exception that failed the end (only the first one is dispatched as `error`). */
  #error?: { value: unknown };

  /**
   * workerd's `dispatchWithFailFast` (web-socket.c++), for a message: every listener's
   * exception is reported (with `spec_compliant_dispatch_exceptions`; without it the first ends
   * the dispatch), then the first one fails the end (`#fail`).
   */
  protected override _dispatchMessage(data: string | ArrayBuffer): void {
    const { error } = this.#inOwnIoContext(() =>
      dispatchInternally(this, () => super._dispatchMessage(data)),
    );
    if (error) this.#fail(error.value, data);
  }

  /** The `error` and `close` events of a finished end are dispatched report-only. */
  protected override _finish(code: number, reason: string, wasClean: boolean, error = false): void {
    // Closed without a close handshake: its peer went away (1006), or its heartbeat stopped.
    const session = endSessions.get(this);
    if (session && !wasClean) session.disconnected = true;
    this.#dispatchReportOnly(() => super._finish(code, reason, wasClean, error));
  }

  /**
   * workerd's `dispatchReportOnly`: with the flag a listener's exception is reported and that is
   * all; without it, the first ends the dispatch and fails the end (an `error` event).
   */
  #dispatchReportOnly(run: () => void): void {
    const r = this.#inOwnIoContext(() => dispatchInternally(this, run));
    if (r.error && r.policy === "propagate") this.#fail(r.error.value);
  }

  /**
   * A listener's exception errors the end out, as workerd's read loop does: the end is CLOSED
   * (no `close` event), its peer is disconnected (close 1006), later sends are dropped, and an
   * `error` event carries the exception (the first one only). `delivered`: the message whose
   * listener threw, which the peer counts as read.
   */
  #fail(error: unknown, delivered?: string | ArrayBuffer): void {
    if (this.#error) return;
    this.#error = { value: error };
    this.#released = true;
    // workerd's `dispatchFailed`: a session still open ends as failed, not closed.
    const session = endSessions.get(this);
    if (session) session.failed = true;
    if (this._state !== 3) {
      const own = this as unknown as { _toAck: number };
      const read = own._toAck + (delivered === undefined ? 0 : byteSize(delivered));
      own._toAck = 0;
      if (read > 0) this._post({ t: "a", n: read });
      this._post({ t: "c", code: 1006, reason: DISCONNECTED });
      this._state = 3;
      this._onClosed();
      const port = this._port;
      if (port) {
        port.onmessage = null;
        try {
          port.close();
        } catch {}
      }
      this._wakeDrainWaiters();
    }
    const event = new ErrorEventClass("error", { message: uncaughtMessage(error), error });
    const r = this.#inOwnIoContext(() => dispatchInternally(this, () => this.dispatchEvent(event)));
    if (r.error && r.policy === "propagate") workerDispatchOf(this).logUncaught(r.error.value);
  }

  /** Half-open, after the peer's close: still sent (the peer, closing, still dispatches them). */
  protected override _sendData(data: string | ArrayBuffer, reserved = false): void {
    if (!this.#peerClosed) {
      super._sendData(data, reserved);
      return;
    }
    if (!reserved) this._reserve(byteSize(data));
    this._post({ t: "m", d: data });
  }

  #enqueue(task: () => Promise<void>): void {
    const run = (this.#chain ?? Promise.resolve()).then(task).catch(() => {});
    this.#chain = run;
    void run.then(() => {
      if (this.#chain === run) this.#chain = undefined;
    });
  }

  /** `close()` checked the code and reason already, with the project's rules. */
  protected override checkClose(_code: number | undefined, _reason: string | undefined): void {}

  /** The end is CLOSED, however it came to be: its session is over. */
  protected override _onClosed(): void {
    serverEnds.delete(this);
    super._onClosed();
    const session = endSessions.get(this);
    if (!session || session.ended) return;
    session.ended = session.failed ? "failed" : session.disconnected ? "disconnected" : "closed";
    for (const waiter of session.waiters.splice(0)) waiter(session.ended);
  }

  /** The event handler attributes' values, and the listener each one was registered with. */
  #handlers: Partial<
    Record<HandlerType, { value: Handler; listener?: (event: Event) => unknown }>
  > = {};

  #getHandler(type: HandlerType): Handler {
    return this.#handlers[type]?.value ?? null;
  }

  /**
   * HTML's event handler attributes: a non-object is `null`; the first non-null value adds a
   * listener that calls whatever the attribute holds when the event comes (a non-callable object
   * is kept, never called), so a later value keeps the first one's place; `null` removes it.
   */
  #setHandler(type: HandlerType, value: unknown): void {
    const v = (typeof value === "object" && value !== null) || typeof value === "function";
    const handler = v ? (value as Handler) : null;
    const slot = this.#handlers[type];
    if (handler === null) {
      if (slot?.listener) this.removeEventListener(type, slot.listener);
      delete this.#handlers[type];
      return;
    }
    if (slot) {
      slot.value = handler;
      return;
    }
    const entry: { value: Handler; listener?: (event: Event) => unknown } = { value: handler };
    // What it returns is a listener's return value: `true` cancels, another value is warned
    // about (statewalker/cellb.dev#601).
    entry.listener = (event) => {
      const fn = entry.value;
      return typeof fn === "function"
        ? (fn as (event: Event) => unknown).call(this, event)
        : undefined;
    };
    this.#handlers[type] = entry;
    this.addEventListener(type, entry.listener);
  }

  get onopen(): Handler {
    return this.#getHandler("open");
  }
  set onopen(value: Handler) {
    this.#setHandler("open", value);
  }
  get onmessage(): Handler {
    return this.#getHandler("message");
  }
  set onmessage(value: Handler) {
    this.#setHandler("message", value);
  }
  get onclose(): Handler {
    return this.#getHandler("close");
  }
  set onclose(value: Handler) {
    this.#setHandler("close", value);
  }
  get onerror(): Handler {
    return this.#getHandler("error");
  }
  set onerror(value: Handler) {
    this.#setHandler("error", value);
  }

  serializeAttachment(v: unknown): void {
    this.#attachment = cloneValue(v, this.enhancedErrors);
  }
  deserializeAttachment(): unknown {
    return cloneValue(this.#attachment, this.enhancedErrors);
  }

  /**
   * Closes every server end of this realm with 1001 (going away): the accepted ones, and those
   * whose client end was handed over but which were never accepted. A shard worker that hands
   * its cells to another tab does it before it stops, and an isolate before it is terminated,
   * so that clients reconnect at once instead of noticing through the heartbeat; Worker code
   * cannot send 1001 itself (`close`).
   */
  static goAway(reason = "moving to another worker"): void {
    for (const ws of serverEnds) {
      serverEnds.delete(ws);
      if (ws.readyState >= 2) continue;
      ws._startClose(1001, reason);
    }
  }

  static {
    dropEnd = (end, dispatch) => {
      if ((end.accepted ? end.#acceptedBy : workerDispatchThatMade(end)) === dispatch) end.#drop();
    };
  }

  /**
   * The Worker that made this end is gone (its runtime closed): its peer sees the connection
   * drop, closed with 1006 and not clean, whatever state the close handshake was in (half-open
   * after the peer's close, or waiting for the echo of its own), and this end is CLOSED without
   * an event, its port released.
   */
  #drop(): void {
    serverEnds.delete(this);
    this.#released = true;
    // Its session ends without a close: the request that answered with it sees it disconnected.
    const session = endSessions.get(this);
    if (session) session.disconnected = true;
    if (this._state !== 3) {
      this._post({ t: "c", code: 1006, reason: DISCONNECTED });
      this._state = 3;
      this._onClosed();
    }
    const port = this._port;
    if (port) {
      port.onmessage = null;
      try {
        port.close();
      } catch {}
    }
    this._wakeDrainWaiters();
  }
}

/**
 * Drops the connection of every server end of this realm that the Worker of `dispatch` made and
 * a client may be waiting on (`CfWebSocket.#drop`): the runtime that runs it is closing, as
 * workerd closes its connections when it shuts down (statewalker/cellb.dev#579). Their clients
 * get close 1006 (`WebSocket disconnected without sending Close frame.`, not clean).
 */
export function dropWebSocketsOf(dispatch: WorkerDispatch): void {
  for (const end of [...serverEnds]) dropEnd(end, dispatch);
}

// Its `on<type>` attributes are its own, in their place among the listeners, as workerd's.
guardPrototype(CfWebSocket.prototype, { attributes: ["open", "message", "error", "close"] });

/** The host's own WebSocket (Node's, or the browser's): the client sockets Worker code opens. */
interface HostSocket {
  readonly readyState: number;
  get binaryType(): string;
  set binaryType(value: string);
  send(data: unknown): void;
  close(code?: number, reason?: string): void;
}
type HostSocketClass = new (
  url: string,
  p?: string | string[] | Record<string, unknown>,
) => HostSocket;
const HostWebSocket = (globalThis as { WebSocket?: HostSocketClass }).WebSocket;

/**
 * The client socket `new WebSocket(url)` gives for an address the internet service refuses, as
 * workerd's: it never opens; an `error` event (workerd's internal error, "Uncaught Error: …") and
 * then a `close` event (1006, "Failed to establish websocket connection") come once the script
 * has returned, and the socket is CLOSED.
 */
class RefusedClientSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly url: string;
  readonly protocol = "";
  readonly extensions = "";
  readonly bufferedAmount = 0;
  readyState = 0;
  #binaryType = "blob";
  #handlers = new Map<string, EventListener>();
  #pedantic: boolean;

  constructor(url: string, pedantic: boolean) {
    super();
    this.url = url;
    this.#pedantic = pedantic;
    adoptInstance(this);
    setTimeout(() => {
      this.readyState = 3;
      const error = internalError();
      // Report-only, as workerd's: a listener's exception never leaves the timer.
      const r = dispatchInternally(this, () => {
        this.dispatchEvent(
          new ErrorEventClass("error", { message: `Uncaught Error: ${error.message}`, error }),
        );
        this.dispatchEvent(
          new WorkersCloseEvent("close", {
            code: 1006,
            reason: "Failed to establish websocket connection",
            wasClean: false,
          }),
        );
      });
      if (r.error && r.policy === "propagate") workerDispatchOf(this).logUncaught(r.error.value);
    }, 0);
  }
  get binaryType(): string {
    return this.#binaryType;
  }
  set binaryType(value: string) {
    if (value === "blob" || value === "arraybuffer") this.#binaryType = value;
  }
  send(_data: unknown): void {
    if (this.readyState === 0) {
      if (this.#pedantic) throw new DOMException("Still in CONNECTING state.", "InvalidStateError");
      throw new TypeError(NOT_ACCEPTED);
    }
  }
  close(_code?: number, _reason?: string): void {}
  #handler(type: string): EventListener | null {
    return this.#handlers.get(type) ?? null;
  }
  #setHandler(type: string, value: unknown): void {
    const old = this.#handlers.get(type);
    if (old) this.removeEventListener(type, old);
    this.#handlers.delete(type);
    if (typeof value === "function") {
      this.#handlers.set(type, value as EventListener);
      this.addEventListener(type, value as EventListener);
    }
  }
  get onopen() {
    return this.#handler("open");
  }
  set onopen(v) {
    this.#setHandler("open", v);
  }
  get onmessage() {
    return this.#handler("message");
  }
  set onmessage(v) {
    this.#setHandler("message", v);
  }
  get onerror() {
    return this.#handler("error");
  }
  set onerror(v) {
    this.#setHandler("error", v);
  }
  get onclose() {
    return this.#handler("close");
  }
  set onclose(v) {
    this.#setHandler("close", v);
  }
}
guardPrototype(RefusedClientSocket.prototype, {
  attributes: ["open", "message", "error", "close"],
});

/**
 * The host's client socket answering as workerd's `new WebSocket(url)`: `binaryType` takes only
 * "blob" and "arraybuffer", exactly (Node's also takes "BLOB"), and starts as "arraybuffer"
 * without `websocket_standard_binary_type` (`standard`); `send()` while CONNECTING throws
 * workerd's TypeError, or, with `pedantic_wpt`, the host's InvalidStateError (the standard's).
 */
function workerdClientClass(pedantic: boolean, standard: boolean) {
  if (!HostWebSocket) return undefined;
  const Host = HostWebSocket;
  const Client = class WebSocket extends Host {
    constructor(...args: ConstructorParameters<typeof Host>) {
      super(...args);
      if (!standard) super.binaryType = "arraybuffer";
      adoptInstance(this);
    }
    override get binaryType(): string {
      return super.binaryType;
    }
    override set binaryType(value: string) {
      if (value === "blob" || value === "arraybuffer") super.binaryType = value;
    }
    /** CLOSED once a listener failed it (failClient), whatever its connection does next. */
    override get readyState(): number {
      return failedClients.has(this) ? 3 : super.readyState;
    }
    override send(data: unknown): void {
      // A failed socket drops what it is given, as workerd's errored-out one does.
      if (failedClients.has(this)) return;
      if (!pedantic && this.readyState === 0) throw new TypeError(NOT_ACCEPTED);
      super.send(data);
    }
    override close(code?: number, reason?: string): void {
      if (failedClients.has(this)) return;
      super.close(code, reason);
    }
  };
  // Its listeners (and handler attributes, which the host's own accessors would add unguarded)
  // are the Worker's; the host's own listeners and dispatches stay its own. A message listener's
  // exception fails the socket (failClient), whose later events the host dispatches go nowhere.
  guardPrototype(Client.prototype, {
    hostInternals: true,
    handlers: ["open", "message", "error", "close"],
    afterRuntimeDispatch(target, event, frame) {
      if (event.type === "message" && frame.error) failClient(target, Host, frame.error.value);
      else if (frame.policy === "propagate" && frame.error)
        frame.dispatch.logUncaught(frame.error.value);
    },
    dropsPlatformDispatches: (target) => failedClients.has(target),
  });
  return Client;
}

/** The client sockets (`new WebSocket(url)`) whose listener failed them. */
const failedClients = new WeakSet<object>();

/** A client socket's connection, once its handshake handed it over (capturingDispatcher). */
interface ClientConnection {
  socket?: { destroy(): void };
}
const clientConnections = new WeakMap<object, ClientConnection>();

/**
 * A message listener's exception errors the client socket out, as workerd's read loop does
 * (web-socket.c++, as for a WebSocketPair end: `#fail`): the socket is CLOSED (no `close`
 * event), its connection is dropped without a close frame (the server sees 1006), later sends
 * are dropped, and an `error` event carries the exception (statewalker/cellb.dev#599). Where the
 * connection cannot be reached (a browser's socket), it is closed with a close frame instead.
 */
function failClient(socket: EventTarget, Host: HostSocketClass, error: unknown): void {
  if (failedClients.has(socket)) return;
  failedClients.add(socket);
  const connection = clientConnections.get(socket)?.socket;
  if (connection) connection.destroy();
  else
    try {
      (Host.prototype as unknown as { close(this: unknown): void }).close.call(socket);
    } catch {
      // Already closing: nothing to send.
    }
  const event = new ErrorEventClass("error", { message: uncaughtMessage(error), error });
  const r = dispatchInternally(socket, () => socket.dispatchEvent(event));
  if (r.error && r.policy === "propagate") workerDispatchOf(socket).logUncaught(r.error.value);
}

/** The host's undici dispatcher of its fetch and WebSocket client (Node), if it has one. */
const hostDispatcher = (): object | undefined => {
  void globalThis.WebSocket; // loads Node's undici, which installs its global dispatcher
  return (globalThis as Record<symbol, unknown>)[Symbol.for("undici.globalDispatcher.1")] as
    | object
    | undefined;
};

/**
 * `dispatcher` (an undici one), with each request's handler wrapped so that the connection an
 * upgrade hands over is kept in `connection`: the client socket's, which failClient drops. The
 * legacy handler's `onUpgrade` and the newer `onRequestUpgrade` are both caught.
 */
function capturingDispatcher(dispatcher: object, connection: ClientConnection): object {
  const handlerOf = (handler: object) =>
    new Proxy(handler, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== "function") return value;
        if (key === "onUpgrade")
          return (status: unknown, headers: unknown, socket: ClientConnection["socket"]) => {
            connection.socket = socket;
            return value.call(target, status, headers, socket);
          };
        if (key === "onRequestUpgrade")
          return (
            c: unknown,
            status: unknown,
            headers: unknown,
            socket: ClientConnection["socket"],
          ) => {
            connection.socket = socket;
            return value.call(target, c, status, headers, socket);
          };
        return value.bind(target);
      },
    });
  return new Proxy(dispatcher, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== "function") return value;
      if (key === "dispatch")
        return (options: unknown, handler: object) =>
          value.call(target, options, handlerOf(handler));
      return value.bind(target);
    },
  });
}

/** The absolute URL of `new WebSocket(url)`, or undefined (the host's class then throws its SyntaxError). */
function parsedUrl(url: unknown): URL | undefined {
  try {
    return new URL(String(url));
  } catch {
    return undefined;
  }
}

/**
 * The `WebSocket` global of Worker code. On workerd one class covers both ends of a
 * WebSocketPair and the client sockets `new WebSocket(url)` opens, and libraries rely on that:
 * the Agents SDK (partyserver) reads attachments with
 * `WebSocket.prototype.deserializeAttachment.call(ws)` and compares `readyState` with
 * `WebSocket.READY_STATE_OPEN`. So its prototype is the server end's (`CfWebSocket`), its
 * statics are workerd's, `instanceof` holds for both kinds, and `new WebSocket(url)` still opens
 * the host's client socket (`workerdClientClass`), within the internet service `network`
 * (core/network.ts: by default, public addresses only). `pedantic`: the project's `pedantic_wpt`;
 * `standard`: its `websocket_standard_binary_type` (a client starts as "blob", else "arraybuffer").
 */
function workersWebSocketClass(pedantic: boolean, network: WorkerNetwork, standard = true) {
  const Client = workerdClientClass(pedantic, standard);
  function WebSocket(this: unknown, url: string, protocols?: string | string[]): object {
    if (!new.target)
      throw new TypeError("Failed to construct 'WebSocket': Please use the 'new' operator.");
    if (!Client) throw new Error("WebSocket clients are not available in this realm.");
    const target = parsedUrl(url);
    if (target && refusedUrlNow(network, target)) {
      const refused = new RefusedClientSocket(target.href, pedantic);
      if (!standard) refused.binaryType = "arraybuffer";
      return refused;
    }
    // Through the network's dispatcher (else the host's), whose connection is kept: a listener
    // that fails the socket drops it (failClient).
    const dispatcher =
      (network.webSocketInit?.dispatcher as object | undefined) ?? hostDispatcher();
    if (!dispatcher) return new Client(url, protocols);
    const list =
      protocols === undefined ? [] : typeof protocols === "string" ? [protocols] : protocols;
    const connection: ClientConnection = {};
    const socket = new Client(url, {
      ...network.webSocketInit,
      dispatcher: capturingDispatcher(dispatcher, connection),
      protocols: list,
    });
    clientConnections.set(socket, connection);
    return socket;
  }
  WebSocket.prototype = CfWebSocket.prototype;
  const states = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 } as const;
  for (const [name, value] of Object.entries(states)) {
    Object.defineProperty(WebSocket, name, { value, enumerable: true });
    Object.defineProperty(WebSocket, `READY_STATE_${name}`, { value, enumerable: true });
  }
  Object.defineProperty(WebSocket, Symbol.hasInstance, {
    value: (v: unknown) =>
      v instanceof CfWebSocket ||
      v instanceof RefusedClientSocket ||
      (HostWebSocket !== undefined && v instanceof HostWebSocket),
  });
  return WebSocket as unknown as typeof CfWebSocket & {
    new (url: string, protocols?: string | string[]): CfWebSocket;
    readonly CONNECTING: 0;
    readonly OPEN: 1;
    readonly CLOSING: 2;
    readonly CLOSED: 3;
  };
}

/** The `WebSocket` global of Worker code (see `workersWebSocketClass`): public addresses only. */
export const WorkersWebSocket = workersWebSocketClass(false, workerNetwork());
/** The `WebSocket` global of a project with the `pedantic_wpt` compatibility flag. */
export const PedanticWorkersWebSocket = workersWebSocketClass(true, workerNetwork());

const classes = new WeakMap<WorkerNetwork, Map<string, typeof WorkersWebSocket>>();
/**
 * The `WebSocket` global of Worker code whose internet service is `network`, for the project's
 * `pedantic_wpt` and `websocket_standard_binary_type` (`standardBinaryType`) flags.
 */
export function workersWebSocketWithin(
  network: WorkerNetwork,
  pedantic: boolean,
  standardBinaryType = true,
): typeof WorkersWebSocket {
  let byFlags = classes.get(network);
  if (!byFlags) {
    byFlags = new Map();
    classes.set(network, byFlags);
  }
  const key = `${pedantic}/${standardBinaryType}`;
  let cls = byFlags.get(key);
  if (!cls) {
    cls = workersWebSocketClass(pedantic, network, standardBinaryType);
    byFlags.set(key, cls);
  }
  return cls;
}

/** `new WebSocketPair()` → `{ 0: client, 1: server }`, entangled over a MessageChannel. */
export class WebSocketPair {
  0: CfWebSocket;
  1: CfWebSocket;
  constructor() {
    const { port1, port2 } = new MessageChannel();
    this[0] = new CfWebSocket(port1);
    this[1] = new CfWebSocket(port2);
    this[0].peer = this[1];
    this[1].peer = this[0];
  }
  /** `const [client, server] = new WebSocketPair()`, as in workerd. */
  *[Symbol.iterator](): IterableIterator<CfWebSocket> {
    yield this[0];
    yield this[1];
  }
}

/**
 * `WebSocketPair` under the `websocket_standard_binary_type` compatibility flag: both ends
 * start with `binaryType` "blob", as browsers' WebSockets do. Without it they start with
 * "arraybuffer", workerd's older default.
 */
export class StandardWebSocketPair extends WebSocketPair {
  constructor() {
    super();
    this[0].binaryType = "blob";
    this[1].binaryType = "blob";
  }
}

/** The WebSocket compatibility flags of a project, as `webSocketPairClass` takes them. */
export interface WebSocketPairFlags extends CloseRules {
  /** `websocket_standard_binary_type`. */
  standardBinaryType: boolean;
  /** `web_socket_auto_reply_to_close` (`CfWebSocket.autoReplyToClose`); on when not given. */
  autoReplyToClose?: boolean;
  /** `enhanced_error_serialization`: errors in an attachment (core/error-serialization.ts). */
  enhancedErrors?: boolean;
  /** `increase_websocket_message_size` (`CfWebSocket.maxMessageSize`). */
  largeMessages?: boolean;
}

const pairClasses = new Map<string, typeof WebSocketPair>();

/**
 * The `WebSocketPair` global of a project with these flags: `StandardWebSocketPair` or
 * `WebSocketPair`, whose ends take the close codes and reasons the flags allow (`closeRules`).
 * One class per combination, so that projects with the same flags share it.
 */
export function webSocketPairClass(flags: WebSocketPairFlags): typeof WebSocketPair {
  const rules: CloseRules = {
    pedanticWpt: flags.pedanticWpt,
    reasonByteLimit: flags.reasonByteLimit,
  };
  const autoReply = flags.autoReplyToClose !== false;
  const enhanced = !!flags.enhancedErrors;
  const maxMessageSize = flags.largeMessages
    ? LARGE_WEBSOCKET_MAX_MESSAGE_SIZE
    : WEBSOCKET_MAX_MESSAGE_SIZE;
  const key = `${flags.standardBinaryType}/${rules.pedanticWpt}/${rules.reasonByteLimit}/${autoReply}/${enhanced}/${maxMessageSize}`;
  let cls = pairClasses.get(key);
  if (!cls) {
    const Base = flags.standardBinaryType ? StandardWebSocketPair : WebSocketPair;
    cls = class WebSocketPair extends Base {
      constructor() {
        super();
        this[0].closeRules = rules;
        this[1].closeRules = rules;
        this[0].autoReplyToClose = autoReply;
        this[1].autoReplyToClose = autoReply;
        this[0].enhancedErrors = enhanced;
        this[1].enhancedErrors = enhanced;
        this[0].maxMessageSize = maxMessageSize;
        this[1].maxMessageSize = maxMessageSize;
      }
    };
    pairClasses.set(key, cls);
  }
  return cls;
}

/**
 * Detaches the CLIENT end returned in a 101 response: its own port, and the frames the server
 * sent before the response was handed over (partyserver greets in onConnect, before it returns
 * the 101), which reached this end and wait in its queue. A holder that replays them
 * (`new CfWebSocket(port, frames)`) needs no relay. Only when this end itself sent frames not
 * yet acknowledged does `detach()` keep a relay (it absorbs their acknowledgements); the frames
 * then travel through it.
 */
export function takeClientEnd(ws: CfWebSocket): { port: MessagePort; frames: Frame[] } {
  const frames = ws.bufferedAmount === 0 ? (ws as unknown as QueueOf)._queue.splice(0) : [];
  let port: MessagePort;
  try {
    port = ws.detach(); // with its queue emptied: the end's own port
  } catch {
    (ws as unknown as QueueOf)._queue.unshift(...frames);
    throw new TypeError("WebSocket end already handed over");
  }
  // Its server end now has a client waiting, accepted or not: `goAway` must reach it.
  const server = ws.peer;
  if (server && server.readyState < 2) serverEnds.add(server);
  return { port, frames };
}

/**
 * Detaches the transport of the CLIENT end returned in a 101 response, so the
 * runtime can hand the raw MessagePort to the real client (transferable). Frames the server
 * sent before the hand-over go to the new holder first, then the rest (ServerWebSocket.detach
 * relays them).
 */
export function takeClientPort(ws: CfWebSocket): MessagePort {
  try {
    const port = ws.detach();
    const server = ws.peer;
    if (server && server.readyState < 2) serverEnds.add(server);
    return port;
  } catch {
    throw new TypeError("WebSocket end already handed over");
  }
}

/**
 * `Response` that also accepts Cloudflare's `{ status: 101, webSocket }` init —
 * the platform `Response` rejects status 101. Provided to user code via ~deps.
 */
/** The platform `Response`, as this module sees it (it is external to user bundles). */
const HostResponse = Response;

/** Browsers drop `Set-Cookie` from every Response they build (Node keeps it). */
const dropsSetCookie = !new HostResponse(null, { headers: { "set-cookie": "a=b" } }).headers.has(
  "set-cookie",
);

export class CellsResponse extends Response {
  readonly #status: number;
  readonly webSocket: CfWebSocket | null;
  constructor(
    body?: BodyInit | null,
    init: ResponseInit & { webSocket?: CfWebSocket | null } = {},
  ) {
    const upgrade = init.status === 101;
    // The init's members read one by one, as Fetch reads a dictionary: an init that is itself a
    // Response (`new Response(body, response)`, as opencode's SDK does) keeps its headers and
    // statusText, which a spread would drop (they are getters on its prototype).
    super(upgrade ? null : body, {
      status: upgrade ? 200 : init.status,
      statusText: init.statusText,
      headers: init.headers,
    });
    this.#status = init.status ?? 200;
    this.webSocket = init.webSocket ?? null;
    // The length a server frames the body with, where workerd knows it (body-length.ts).
    if (!upgrade) noteInitLength(this.body, body);
    if (dropsSetCookie) {
      // In a browser the platform's headers drop `Set-Cookie`, which Workers set (Astro appends
      // its cookies to the response): the response keeps its headers in a standalone `Headers`,
      // the ones the platform derived (content-type) plus the Set-Cookie values of the init.
      const headers = new Headers(super.headers);
      const given = init.headers instanceof Headers ? init.headers : new Headers(init.headers);
      for (const c of given.getSetCookie()) headers.append("set-cookie", c);
      Object.defineProperty(this, "headers", {
        value: headers,
        configurable: true,
        enumerable: true,
      });
    }
  }
  get status(): number {
    // Static helpers (CellsResponse.json(), .redirect(), .error()) may build instances
    // without running this constructor: fall back to the platform's status.
    return #status in this ? this.#status : super.status;
  }

  /**
   * Every platform `Response` is a Workers `Response`, as on workerd: `Response.json()`,
   * `Response.redirect()` and `Response.error()` (the platform's static helpers, which build
   * platform instances, not instances of this subclass) and `fetch()` results pass
   * `instanceof Response` in Worker code. Astro checks every endpoint's result that way.
   */
  static [Symbol.hasInstance](v: unknown): boolean {
    return v instanceof HostResponse;
  }

  // In a browser the platform's static helpers build platform responses, whose headers drop
  // `Set-Cookie`: these build instances of this class there (`Response.json()` is how most
  // APIs answer, and their cookies are appended to it afterwards).
  static override json(data: unknown, init: ResponseInit = {}): Response {
    if (!dropsSetCookie) {
      const res = super.json(data, init);
      // bytes in memory: their length is known once read (the platform keeps it to itself)
      noteBodyLength(res.body, WHOLE);
      return res;
    }
    const headers = new Headers(init.headers);
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    return new CellsResponse(JSON.stringify(data), { ...init, headers });
  }

  static override redirect(url: string | URL, status = 302): Response {
    if (!dropsSetCookie) return super.redirect(url, status);
    if (![301, 302, 303, 307, 308].includes(status))
      throw new RangeError(`Invalid status ${status}`);
    const base = (globalThis as { location?: { href: string } }).location?.href;
    return new CellsResponse(null, { status, headers: { location: new URL(url, base).href } });
  }
}

/** Workers `WebSocketRequestResponsePair` (ctx.setWebSocketAutoResponse). */
export class WebSocketRequestResponsePair {
  readonly request: string;
  readonly response: string;
  constructor(request: string, response: string) {
    this.request = request;
    this.response = response;
  }
}
