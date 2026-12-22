import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import {
  type BrotliCompress,
  createBrotliCompress,
  createGzip,
  type Gzip,
  constants as zlibConstants,
} from "node:zlib";
import { sentDrains } from "../ws/body-chunks.js";
import { encodedSourceOf, encodedStream } from "../ws/body-codings.js";
import { bodyLength, closesConnection, proxiedBody, WHOLE } from "../ws/body-length.js";
import { byteEntries } from "../ws/fetch-text.js";
import {
  type ClientGoneListener,
  clientDisconnected,
  clientGoneWith,
  tellClientGone,
} from "../ws/request-signal.js";
import { encodesBodyManually, wireReason } from "../ws/workers-fetch.js";

/**
 * A fleet node's public listener writes answers as workerd's HTTP server does (kj-hyper's
 * `ResponseSender::send` and `Head`, workerd 1.20261217.1; statewalker/cellb.dev#535,
 * statewalker/cellb.dev#536):
 *
 * - The Worker's `Connection`, `Keep-Alive`, `TE`, `Trailer`, `Upgrade`, `Content-Length` and
 *   `Transfer-Encoding` are not sent (kj's connection headers): the server frames the body
 *   itself, with `Content-Length` when its length is known (body-length.ts), else chunked
 *   (HTTP/1.0: ended with the connection). 204 and 304 get no framing, 205 `Content-Length: 0`.
 *   A HEAD answer announces the body's length unless it is 0; one whose Worker set
 *   `Content-Length` or `Transfer-Encoding` keeps its `Content-Length` (and drops the other).
 * - `Connection: close` first when the answer closes the connection (a leaving node's, an
 *   exception's); otherwise `Connection: close` last when the client asked to close (an
 *   HTTP/1.0 client's `Connection: keep-alive` when it asked to keep it), and none else. The
 *   connection ends after the answer when either says so.
 * - No `Date` the Worker did not set (workerd writes none).
 * - A client that ends its side after its request (half-close) gets its answers, then the end of
 *   the connection.
 * - A body that fails, or does not hold its announced length, drops the connection: before the
 *   head when it failed before its first bytes, else after the bytes sent. The head goes as soon
 *   as the first bytes are not ready at once.
 *
 * A body whose Response says `Content-Encoding: gzip` (exactly) or `br` goes compressed, its
 * length then unknown, unless the Response was made with `encodeBody: "manual"` (workerd's
 * `getContentEncoding`). A `text/event-stream` one is flushed after each write, as workerd's
 * (statewalker/cellb.dev#573).
 *
 * What differs: the status line says HTTP/1.1 to an HTTP/1.0 client (Node writes no other;
 * workerd says HTTP/1.0), header names are lowercase and in the Headers' order; a fetched answer
 * the origin sent encoded goes encoded again (Node's fetch() decodes it, and keeps no way to the
 * bytes it received), where workerd sends the origin's bytes with their length.
 */

/** The headers the server sets itself, whatever the Worker set (kj's `connectionHeaders`). */
const CONNECTION_HEADERS = new Set([
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
  "content-length",
  "transfer-encoding",
]);

/** The headers of a WebSocket handshake the server sets itself (kj-hyper's `Protocol::WebSocket`). */
const HANDSHAKE_HEADERS = new Set([
  ...CONNECTION_HEADERS,
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-accept",
  "sec-websocket-extensions",
]);

/**
 * The lines a Worker's 101 adds to the handshake, as workerd writes them after the handshake's
 * own (`Connection`, `Upgrade`, `Sec-WebSocket-Accept`; kj-hyper's `accept_websocket`): each of
 * its headers but those, its `Sec-WebSocket-Protocol` (the subprotocol it chose, or none)
 * included.
 */
export const handshakeLines = (answer: Response): string[] =>
  byteEntries(answer.headers)
    .filter(([k]) => !HANDSHAKE_HEADERS.has(k))
    .map(([k, v]) => `${k}: ${v}`);

const INTERNAL_ERROR = "Internal Server Error";

/** Per connection: the answers not yet sent, and whether the client ended its side. */
interface Connection {
  pending: number;
  ended: boolean;
}
const connections = new WeakMap<Socket, Connection>();

/**
 * Sets `server` up to answer as workerd's server does: a client that half-closes still gets its
 * answers (Node's default ends such a connection unanswered), then the connection ends.
 */
export function servesAsWorkerd(server: Server): void {
  // (http.Server's own switch, which Node's types leave out)
  (server as Server & { httpAllowHalfOpen: boolean }).httpAllowHalfOpen = true;
  server.prependListener("request", (req: IncomingMessage, res: ServerResponse) => {
    const socket = req.socket;
    let connection = connections.get(socket);
    if (!connection) {
      const c: Connection = { pending: 0, ended: false };
      connections.set(socket, c);
      socket.once("end", () => {
        c.ended = true;
      });
      connection = c;
    }
    const c = connection;
    c.pending++;
    res.once("close", () => {
      // Node ends a half-closed connection only when an answer says to close: the last one
      // ends it here, as workerd does.
      if (--c.pending === 0 && c.ended && !socket.destroyed) socket.end();
    });
  });
}

/** The tokens of a `Connection` header, lowercased. */
const tokens = (value: string | undefined): string[] =>
  (value ?? "").split(",").map((t) => t.trim().toLowerCase());

const isHttp10 = (req: IncomingMessage) => req.httpVersionMajor === 1 && req.httpVersionMinor === 0;

/**
 * Writes `answer` to the client of `req` as workerd's server writes it. `closing`: the
 * connection closes after it (a leaving node: workerd's draining). Settles once it is sent, or
 * dropped.
 */
export async function sendAnswer(
  req: IncomingMessage,
  res: ServerResponse,
  answer: Response,
  closing = false,
): Promise<void> {
  const head = req.method === "HEAD";
  if (res.destroyed) return discard(answer.body, req.socket);
  // A WebSocket handshake answers only an upgrade, which the listener's `upgrade` handler
  // takes; Response.error() is no answer, and a body read or taken cannot be sent: on workerd,
  // each fails the request, which is answered as an exception is.
  if (
    answer.status === 101 ||
    answer.type === "error" ||
    answer.bodyUsed ||
    answer.body?.locked === true
  )
    return sendInternalError(req, res);
  const status = answer.status;
  // The handler is done once a body workerd writes after it goes, or none: the request's signal
  // aborts only while the Worker still streams its body itself (as `worker-entrypoint.c++` does).
  if (head || status === 204 || status === 205 || status === 304 || proxiedBody(answer.body))
    settled.add(res);
  const fields = byteEntries(answer.headers);
  const coding = answer.body && !encodesBodyManually(answer) ? encodingOf(fields) : undefined;
  // A body read decoded whose bytes came in this very coding (a Fetcher's answer, made with
  // `encodeBody: "manual"`): its bytes go as they came, with their length, as workerd's pump of
  // such a stream into an output of the same coding passes them through.
  const asCame = coding ? encodedSourceOf(answer.body, coding) : undefined;
  const encoding = asCame ? undefined : coding;
  const body = asCame ?? answer.body;
  // The Worker's own framing, which a HEAD answer keeps (kj's HeadResponse protocol).
  let ownLength: string | undefined;
  let ownChunked = false;
  for (const [k, v] of fields)
    if (k === "content-length") ownLength = v;
    else if (k === "transfer-encoding") ownChunked = true;
  const described = head && (ownLength !== undefined || ownChunked);
  if (described && ownLength !== undefined && ownChunked) {
    // Framed both ways: workerd's server (hyper) refuses to write it, and drops the connection.
    discard(body, req.socket);
    drop(res);
    return;
  }
  let length =
    status === 204 || status === 205 || status === 304
      ? 0
      : encoding
        ? undefined
        : bodyLength(body);
  let whole: Uint8Array | undefined;
  if (length === WHOLE && body) {
    // In memory, its length known once read (a FormData's).
    try {
      whole = new Uint8Array(await new Response(body).arrayBuffer());
    } catch {
      return sendInternalError(req, res);
    }
    length = whole.byteLength;
  }
  const headers: string[] = [];
  const closes = closing || closesConnection(answer);
  if (closes) headers.push("Connection", "close");
  if (described) {
    if (ownLength !== undefined) headers.push("Content-Length", ownLength);
  } else if (status === 204 || status === 304) {
    // no framing
  } else if (head && length === 0 && status !== 205) {
    // an empty body is not announced to HEAD
  } else if (length !== undefined) headers.push("Content-Length", String(length));
  else if (head) {
    // no chunks for HEAD (hyper writes none)
  } else if (!isHttp10(req)) headers.push("Transfer-Encoding", "chunked");
  // HTTP/1.0: no chunks, whatever its TE says; the body ends with the connection.
  else res.removeHeader("transfer-encoding");
  for (const [k, v] of fields) if (!CONNECTION_HEADERS.has(k)) headers.push(k, v);
  if (!closes) {
    const asked = tokens(req.headers.connection);
    if (!isHttp10(req) && asked.includes("close")) headers.push("Connection", "close");
    else if (isHttp10(req) && asked.includes("keep-alive"))
      headers.push("Connection", "keep-alive");
    // Else no header, and Node keeps the connection as the request asked (HTTP/1.1: kept).
    else res.removeHeader("connection");
  }
  res.sendDate = false;
  try {
    res.writeHead(status, wireReason(answer), headers);
  } catch {
    discard(body, req.socket);
    return sendInternalError(req, res);
  }
  if (whole) {
    res.end(head ? undefined : whole);
    return;
  }
  if (head || status === 204 || status === 304 || !body) {
    res.end();
    // workerd's server reads a HEAD answer's body for nobody (its discarding sink).
    discard(body, req.socket);
    return;
  }
  const contentType = fields.find(([k]) => k === "content-type")?.[1];
  const sent = !encoding
    ? body
    : isEventStream(contentType)
      ? flushedEncodedBody(body, encoding)
      : encodedStream(body, encoding);
  await pump(sent, res, length);
}

/**
 * How workerd's server encodes a body whose Response has `fields` (`getContentEncoding`):
 * `Content-Encoding: gzip`, exactly, or `br` (`brotli_content_encoding`, which CellB always
 * follows); any other is sent as it is.
 */
function encodingOf(fields: [string, string][]): "gzip" | "br" | undefined {
  const value = fields.find(([k]) => k === "content-encoding")?.[1];
  return value === "gzip" || value === "br" ? value : undefined;
}

/** A type or subtype of workerd's MIME parser: its token table holds `\` as well. */
const MIME_TOKEN = /^[!#$%&'*+\\\-.^_`|~0-9A-Za-z]+$/;

/**
 * Whether workerd's server flushes an encoded body whose Content-Type is `value` after each write:
 * when the type `MimeType::extract` finds is `text/event-stream`. The value's comma-separated
 * types (a comma inside a quoted string, or after a backslash, separates nothing) are read in
 * turn, and the last valid one wins, the wildcard type aside; a type is a token, a slash and a
 * token, leading whitespace and the subtype's trailing whitespace aside, its parameters and case
 * not counting.
 */
function isEventStream(value: string | undefined): boolean {
  if (value === undefined) return false;
  let essence: string | undefined;
  let start = 0;
  const part = (end: number) => {
    const text = value.slice(start, end).replace(/^[\r\n\t ]+/, "");
    const slash = text.indexOf("/");
    if (slash < 0) return;
    const type = text.slice(0, slash);
    const semicolon = text.indexOf(";", slash + 1);
    const subtype = text
      .slice(slash + 1, semicolon < 0 ? undefined : semicolon)
      .replace(/[\r\n\t ]+$/, "");
    if (!MIME_TOKEN.test(type) || !MIME_TOKEN.test(subtype)) return;
    if (type === "*" && subtype === "*") return;
    essence = `${type}/${subtype}`.toLowerCase();
  };
  for (let i = 0; i < value.length; i++) {
    const escaped = i > 0 && value[i - 1] === "\\";
    if (value[i] === '"' && !escaped) {
      i++;
      while (i < value.length && (value[i] !== '"' || value[i - 1] === "\\")) i++;
    } else if (value[i] === "," && !escaped) {
      part(i);
      start = i + 1;
    }
  }
  part(value.length);
  return essence === "text/event-stream";
}

/** kj's compressor output buffers (`KJ_GZ_BUF_SIZE`, `KJ_BROTLI_BUF_SIZE`): its writes' largest. */
const KJ_BUFFER = { gzip: 16_384, br: 8_192 } as const;

/**
 * Room in a compressor's readable side for all a call gives, so that its callback never waits
 * (Node's Transform option, which its zlib types do not list).
 */
const ROOM = { readableHighWaterMark: 2 ** 30 };

/**
 * `body` compressed as workerd's server compresses an event stream (`FlushCompressionAfterWrite`):
 * each chunk written to kj's compressor, then flushed (`Z_SYNC_FLUSH`, `BROTLI_OPERATION_FLUSH`),
 * an empty chunk too, and what each of those steps gives sent as chunks of at most kj's buffer;
 * the end finishes the stream. Nothing for a body that gives no chunk. Node's zlib and Brotli
 * give the bytes workerd's give.
 */
function flushedEncodedBody(
  body: ReadableStream,
  encoding: "gzip" | "br",
): ReadableStream<Uint8Array> {
  // A Worker's stream goes in workerd's writes: one per draining read, its empty writes too
  // (`sentDrains`); any other body, one write per chunk.
  const drains = sentDrains(body);
  const reader = drains
    ? {
        read: async (): Promise<{ done: true } | { done: false; value: Uint8Array[] }> => {
          const r = await drains.next();
          return r.done ? { done: true } : { done: false, value: r.value };
        },
        cancel: async (reason?: unknown) => {
          await drains.return(undefined);
          await body.cancel(reason).catch(() => {});
        },
      }
    : (() => {
        const r = body.getReader();
        return {
          read: async (): Promise<{ done: true } | { done: false; value: Uint8Array[] }> => {
            const x = await r.read();
            return x.done ? { done: true } : { done: false, value: [bytesOf(x.value)] };
          },
          cancel: (reason?: unknown) => r.cancel(reason),
        };
      })();
  let codec: Gzip | BrotliCompress | undefined;
  const open = () =>
    // Read in paused mode (`read()` once each call is through), with room for all its output:
    // what a call gives is in the stream's buffer when its callback runs, whenever Node's `data`
    // events would have come.
    encoding === "gzip"
      ? createGzip({ chunkSize: KJ_BUFFER.gzip, ...ROOM })
      : createBrotliCompress({
          chunkSize: KJ_BUFFER.br,
          ...ROOM,
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 5,
            [zlibConstants.BROTLI_PARAM_LGWIN]: 19,
          },
        });
  /**
   * What one call into the compressor gives (a write, a flush, the finish), as kj writes it: kj's
   * `pump` writes the output of each `deflate()` or `BrotliEncoderCompressStream()` call, which
   * fills its buffer before the next, so the call's output cut at its buffer's size.
   */
  const step = (z: Gzip | BrotliCompress, run: (done: (e?: Error | null) => void) => void) =>
    new Promise<Uint8Array[]>((resolve, reject) => {
      const failed = (e: Error) => reject(e);
      z.once("error", failed);
      run((e) => {
        z.off("error", failed);
        if (e) return reject(e);
        const output: Buffer[] = [];
        for (let b: Buffer | null = z.read(); b !== null; b = z.read()) output.push(b);
        const bytes = Buffer.concat(output);
        const pieces: Uint8Array[] = [];
        for (let at = 0; at < bytes.length; at += KJ_BUFFER[encoding])
          pieces.push(bytes.subarray(at, at + KJ_BUFFER[encoding]));
        resolve(pieces);
      });
    });
  const flush =
    encoding === "gzip" ? zlibConstants.Z_SYNC_FLUSH : zlibConstants.BROTLI_OPERATION_FLUSH;
  const finish =
    encoding === "gzip" ? zlibConstants.Z_FINISH : zlibConstants.BROTLI_OPERATION_FINISH;
  return new ReadableStream<Uint8Array>({
    // A pull that enqueues nothing is not called again: it reads on until a step gives bytes.
    async pull(ctl) {
      for (;;) {
        const r = await reader.read();
        if (r.done) {
          const z = codec;
          if (z) {
            for (const piece of await step(z, (done) => z.flush(finish, () => done())))
              ctl.enqueue(piece);
            z.destroy();
          }
          ctl.close();
          return;
        }
        codec ??= open();
        const z = codec;
        const pieces: Uint8Array[] = [];
        for (const bytes of r.value)
          pieces.push(...(await step(z, (done) => z.write(bytes, done))));
        pieces.push(...(await step(z, (done) => z.flush(flush, () => done()))));
        for (const piece of pieces) ctl.enqueue(piece);
        if (pieces.length) return;
      }
    },
    cancel(reason) {
      void reader.cancel(reason).catch(() => {});
      codec?.destroy();
    },
  });
}

/**
 * workerd's answer to an exception (`send_closing`): a bare `500 Internal Server Error`, which
 * closes the connection. After the head went, the answer is dropped instead.
 */
export function sendInternalError(req: IncomingMessage, res: ServerResponse): void {
  if (res.destroyed) return;
  if (res.headersSent) {
    drop(res);
    return;
  }
  settled.add(res);
  res.sendDate = false;
  res.writeHead(500, INTERNAL_ERROR, [
    "Connection",
    "close",
    "Content-Length",
    String(INTERNAL_ERROR.length),
  ]);
  res.end(req.method === "HEAD" ? undefined : INTERNAL_ERROR);
}

/** Whether `p` settles before the next turn of the event loop. */
const settlesSoon = (p: Promise<unknown>): Promise<boolean> =>
  Promise.race([
    p.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((r) => setImmediate(() => r(false))),
  ]);

/** A chunk of a body as bytes; anything else fails the body, as on workerd. */
function bytesOf(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk))
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (Object.prototype.toString.call(chunk) === "[object ArrayBuffer]")
    return new Uint8Array(chunk as ArrayBuffer);
  throw new TypeError("This ReadableStream did not return bytes.");
}

/**
 * Sends `body` (`length` bytes, if known) after the head, keeping to what the client reads;
 * a failure, or another length, drops the connection. A client that goes cancels the body.
 */
async function pump(body: ReadableStream, res: ServerResponse, length: number | undefined) {
  const reader = body.getReader();
  let gone = false;
  const onClose = () => {
    gone = true;
    void reader.cancel().catch(() => {});
  };
  res.once("close", onClose);
  try {
    let next = reader.read();
    // The head goes at once when the first bytes are not ready (else with them); a body that
    // fails before its first bytes is dropped before its head, as workerd's server does. (An
    // empty write sends it as latin1: flushHeaders() would send its bytes as UTF-8.)
    if (!(await settlesSoon(next)) && !gone) res.write(NOTHING);
    let sent = 0;
    for (;;) {
      const { done, value } = await next;
      if (gone) return;
      if (done) break;
      const bytes = bytesOf(value);
      sent += bytes.byteLength;
      if (length !== undefined && sent > length) throw new RangeError("more bytes than announced");
      if (bytes.byteLength) {
        const room = res.write(bytes);
        // Each write its own chunk, as kj-http frames each write: Node 24's ServerResponse corks
        // itself on a write and joins the writes of one tick into one chunk (its uncork).
        // (Its uncork may emit `drain` at once: wait only while one is still due.)
        while (res.writableCorked) res.uncork();
        if (!room && res.writableNeedDrain) await drained(res);
      }
      if (gone) return;
      next = reader.read();
    }
    if (length !== undefined && sent !== length) throw new RangeError("fewer bytes than announced");
    res.off("close", onClose);
    res.end();
  } catch (e) {
    res.off("close", onClose);
    void reader.cancel(e).catch(() => {});
    drop(res);
  }
}

const NOTHING = new Uint8Array(0);

/** Drops the connection of `res`, once what was written of it went (Node holds a write a tick). */
function drop(res: ServerResponse): void {
  settled.add(res);
  const socket = res.socket;
  if (socket?.writableCorked) socket.uncork();
  res.destroy();
}

/**
 * Requests whose handler is done as workerd's server sees it, before their answer is written in
 * full: the answer failed (an exception, a failing body), or its body is one workerd writes once
 * the handler is done (`proxiedBody`). Their signal no longer aborts when the client goes away.
 */
const settled = new WeakSet<ServerResponse>();

/**
 * `request` with the signal workerd's `enable_request_signal` gives an incoming request
 * (ws/request-signal.ts): it aborts when the client of `res` goes away before its answer is
 * complete (the connection closed, not half-closed), with workerd's `AbortError: The client has
 * disconnected`. It is made the first time it is read: most handlers never read it, and a host
 * Request given a signal costs microseconds more a request.
 */
export function withClientSignal<R extends Request>(request: R, res: ServerResponse): R {
  let controller: AbortController | undefined;
  let gone = false;
  const listeners: ClientGoneListener[] = [];
  const abort = () => controller?.abort(clientDisconnected());
  res.once("close", () => {
    if (res.writableFinished || settled.has(res)) return;
    gone = true;
    tellClientGone(listeners, abort);
  });
  // The runtime hears it too, signal or none (the event's work goes with it, core/event-work.ts).
  clientGoneWith(request, (listener) => {
    if (gone) listener(abort);
    else listeners.push(listener);
  });
  Object.defineProperty(request, "signal", {
    configurable: true,
    enumerable: false,
    get: () => {
      if (!controller) {
        controller = new AbortController();
        if (gone) abort();
      }
      return controller.signal;
    },
  });
  return request;
}

/** Settles once `res` takes more, or is closed. */
const drained = (res: ServerResponse) =>
  new Promise<void>((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.on("drain", done);
    res.on("close", done);
  });

/** Reads `body` to its end for nobody, unless the connection goes first. */
function discard(body: ReadableStream | null, socket: Socket): void {
  if (!body || body.locked) return;
  const reader = body.getReader();
  const stop = () => void reader.cancel().catch(() => {});
  socket.once("close", stop);
  const next = (): Promise<void> =>
    reader.read().then(
      ({ done }) => (done ? void socket.off("close", stop) : next()),
      () => void socket.off("close", stop),
    );
  void next();
}
