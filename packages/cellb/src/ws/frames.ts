/**
 * Wire protocol of a WebSocket carried by a MessagePort (both directions):
 * `@statewalker/webrun-http-browser`'s frames (version `WS_PORT_PROTOCOL_VERSION`), spoken by its
 * client (`createWebSocketClass`) and by the ends of cellb's WebSocketPairs.
 *
 *   m  a message (an ArrayBuffer is transferred)
 *   c  close, initiating or echo
 *   p  ping (client → server), carries the client's heartbeat period
 *   q  pong (server → client)
 *   a  ack: the receiver dispatched `n` more bytes of messages (the sender's `bufferedAmount`)
 *
 * MessagePorts never report that the other side died (no `close` event in browsers), so both
 * ends run a heartbeat: the client pings every `hb` ms and closes with 1006 when pongs stop for
 * 2·hb; the server closes with 1006 when pings stop for 3·hb. This is what makes a socket notice a
 * closed tab. A hidden tab's client announces a longer period (its timers are throttled).
 */
export type Frame =
  | { t: "m"; d: string | ArrayBuffer }
  | { t: "c"; code: number; reason: string }
  | { t: "p"; hb: number }
  | { t: "q" }
  | { t: "a"; n: number };
// Declared here, not imported from webrun-http-browser/sw: its declarations name ServiceWorker
// types, and cellb's must compile with the DOM lib alone (scripts/pack-check.mjs). The two are
// kept the same by test/p07w-websocket.test.ts.

/** What a message adds to the sender's `bufferedAmount` (WHATWG: UTF-8 bytes of a string). */
export function byteSize(d: string | ArrayBuffer): number {
  return typeof d === "string" ? new TextEncoder().encode(d).byteLength : d.byteLength;
}

export function toFrameData(data: unknown): string | ArrayBuffer {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return data.slice(0);
  if (ArrayBuffer.isView(data))
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  throw new TypeError(
    "WebSocket.send: unsupported data type (string, ArrayBuffer or ArrayBufferView)",
  );
}

/**
 * The compatibility flags workerd's `close()` checks depend on: `pedanticWpt` (`pedantic_wpt`:
 * only 1000 and 3000–4999 may be sent, else 1000–4999 but 1004–1006 and 1015) and
 * `reasonByteLimit` (`websocket_close_reason_byte_limit`, on from compatibility date
 * 2026-03-03: a reason of more than 123 UTF-8 bytes is refused, else any length is sent).
 */
export interface CloseRules {
  pedanticWpt: boolean;
  reasonByteLimit: boolean;
}

/** workerd's defaults for a current compatibility date and no flags. */
export const DEFAULT_CLOSE_RULES: CloseRules = { pedanticWpt: false, reasonByteLimit: true };

/**
 * workerd's `close(code, reason)` checks (web-socket.c++ `close`), in its order: the code, the
 * reason's length, then a reason without a code.
 */
export function checkClose(
  code?: number,
  reason?: string,
  rules: CloseRules = DEFAULT_CLOSE_RULES,
): void {
  if (code !== undefined) {
    const sendable = rules.pedanticWpt
      ? code === 1000 || (code >= 3000 && code <= 4999)
      : code >= 1000 &&
        code < 5000 &&
        code !== 1004 &&
        code !== 1005 &&
        code !== 1006 &&
        code !== 1015;
    if (!sendable)
      throw new DOMException(`Invalid WebSocket close code: ${code}.`, "InvalidAccessError");
  }
  if (
    rules.reasonByteLimit &&
    reason !== undefined &&
    new TextEncoder().encode(reason).byteLength > 123
  )
    throw new DOMException(
      "WebSocket close reason must not be longer than 123 bytes when UTF-8 encoded.",
      "SyntaxError",
    );
  if (reason !== undefined && code === undefined)
    throw new DOMException(
      "If you specify a WebSocket close reason, you must also specify a code.",
      "InvalidAccessError",
    );
}

/** CloseEvent is not a global in every runtime (Node 22): a compatible Event subclass. */
export class CellsCloseEvent extends Event {
  readonly code: number;
  readonly reason: string;
  readonly wasClean: boolean;
  constructor(type: string, init: { code?: number; reason?: string; wasClean?: boolean } = {}) {
    super(type);
    this.code = init.code ?? 1005;
    this.reason = init.reason ?? "";
    this.wasClean = init.wasClean ?? false;
  }
}

/** One side of a frame relay: a MessagePort, or a port of a multiplexer. */
export interface FrameEnd {
  post(f: Frame): void;
  listen(fn: (f: Frame) => void): void;
  close(): void;
}

export const portEnd = (port: MessagePort): FrameEnd => ({
  post: (f) => port.postMessage(f),
  listen: (fn) => {
    port.onmessage = (e) => fn(e.data as Frame);
  },
  close: () => port.close(),
});

/**
 * Relays a socket's frames between `a` and `b`. Once a close frame has passed each way (the
 * closing handshake) both ends are closed, after a moment for the last frames to arrive.
 * Returns a function that ends the relay at once, telling `a` the socket closed with `code`;
 * `onDone` runs when the relay ends either way.
 */
export function relayFrames(
  a: FrameEnd,
  b: FrameEnd,
  onDone?: () => void,
): (code: number, reason: string) => void {
  let fromA = false;
  let fromB = false;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    onDone?.();
    const t = setTimeout(() => {
      a.close();
      b.close();
    }, 1_000);
    (t as { unref?(): void }).unref?.();
  };
  a.listen((f) => {
    b.post(f);
    if (f.t !== "c") return;
    fromA = true;
    if (fromB) finish();
  });
  b.listen((f) => {
    a.post(f);
    if (f.t !== "c") return;
    fromB = true;
    if (fromA) finish();
  });
  return (code, reason) => {
    if (done) return;
    a.post({ t: "c", code, reason });
    finish();
  };
}
