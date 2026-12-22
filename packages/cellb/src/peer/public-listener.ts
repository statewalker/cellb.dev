import { createServer, type IncomingMessage, ServerResponse } from "node:http";
import { Server as NetServer, type Socket } from "node:net";
import { withClientAddress } from "../core/client-address.js";
import { withUpgrade } from "../ws/upgrade.js";
import { bridgeUpgrade } from "./celld-peer.js";
import {
  handshakeLines,
  sendAnswer,
  sendInternalError,
  servesAsWorkerd,
  withClientSignal,
} from "./workerd-http.js";

/**
 * A fleet node's public listener (`cellb serve`), in both storage formats, as workerd serve's HTTP
 * server (kj-hyper, workerd 1.20261217.1):
 *
 * - A request goes to `ingress`, and its answer is written as workerd writes it (workerd-http.ts).
 * - A connection waits 15 s for a request's head (kj-hyper's header timeout), from its start and
 *   again from the end of its last answer, the bytes of a head that has not ended not counting;
 *   then it closes, saying nothing (statewalker/cellb.dev#575).
 * - A WebSocket upgrade (`Upgrade: websocket`) goes to `upgrade`. Its 101 is bridged to the
 *   client, with the Worker's headers (its `Sec-WebSocket-Protocol` too, never one `ws` picks);
 *   any other answer is written as any other, and the connection goes on serving
 *   requests, those the client sent after it included; an exception is workerd's bare 500. A
 *   request asking for any other upgrade (`Upgrade: h2c`) is a plain request, its `Upgrade` and
 *   `Connection` as the client sent them (statewalker/cellb.dev#546).
 * - close() drains, as workerd serve on SIGTERM (kj-hyper's `Shutdown`; statewalker/cellb.dev#545):
 *   no connection is accepted any more and the idle ones close; the requests in flight finish,
 *   each answer sent from then on saying `Connection: close`, and each connection ends after its
 *   answer; an open WebSocket goes on until it closes. `drainMs` bounds it all (workerd waits as
 *   long as they take, until a supervisor's grace period ends the process), then whatever is left
 *   is cut. A celld-format node keeps its idle connections `lingerMs` first, so that a request
 *   already on its way is answered (statewalker/cellb.dev#222), where workerd closes them at once.
 */
export interface PublicListenerOptions {
  host: string;
  port: number;
  /** A request, to the node's Worker. */
  ingress: (req: Request) => Promise<Response>;
  /** A WebSocket upgrade request, to the node's Worker. */
  upgrade: (req: Request) => Promise<Response>;
  /** What the node could not hand to its Worker, or what its Worker threw. */
  log: (message: string) => void;
  /** How long close() lets requests and WebSockets finish (default 5 s). */
  drainMs?: number;
  /** How long close() keeps the idle connections first (default 0, as workerd). */
  lingerMs?: number;
}

export interface PublicListener {
  /** `http://host:port`. */
  url: string;
  /** Drains (see PublicListenerOptions), then stops listening. Idempotent. */
  close(): Promise<void>;
}

/** The TCP peer of a request, for workerd serve's `request.cf.clientIp`. */
const peerOf = (req: IncomingMessage) => ({
  address: req.socket.remoteAddress,
  port: req.socket.remotePort,
  family: req.socket.remoteFamily,
});

/** A request that asks for a WebSocket (only those are upgrades here). */
const isWebSocketUpgrade = (req: IncomingMessage) =>
  String(req.headers.upgrade ?? "")
    .trim()
    .toLowerCase() === "websocket";

/** Node's own mark of an answer after which it ends the connection (`OutgoingMessage#_last`). */
const closesAfter = (res: ServerResponse) => (res as ServerResponse & { _last?: boolean })._last;

const NO_BYTES = Buffer.alloc(0);

/**
 * How long a connection waits for a request's head, whole: kj-hyper's `header_read_timeout` on
 * workerd serve. Then it closes, saying nothing (no 408).
 */
const HEAD_TIMEOUT_MS = 15_000;

/**
 * `ws` writes a 101's head as one string, which a socket encodes as UTF-8, while its lines hold
 * header bytes as Latin-1 characters (`byteEntries`), as Node writes its own heads: that one
 * write goes as Latin-1. Later writes (a text message's string among them) go as before.
 */
function writeNextAsLatin1(socket: Socket): void {
  const own = Object.hasOwn(socket, "write");
  const write = socket.write;
  socket.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (own) socket.write = write;
    else delete (socket as Partial<Socket>).write;
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk;
    return (write as (...args: unknown[]) => boolean).call(socket, bytes, ...rest);
  }) as Socket["write"];
}

/** Starts a fleet node's public listener (see PublicListenerOptions). */
export async function startPublicListener(o: PublicListenerOptions): Promise<PublicListener> {
  const drainMs = o.drainMs ?? 5_000;
  let leaving = false;
  let inFlight = 0;
  let settled: (() => void) | undefined;
  /** WebSocket connections, from their upgrade request until they close. */
  const upgraded = new Set<Socket>();
  const sockets = new Set<Socket>();
  const done = () => {
    if (inFlight === 0 && upgraded.size === 0) settled?.();
  };

  const toRequest = (req: IncomingMessage, body?: Uint8Array) => {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers))
      if (typeof v === "string") headers.set(k, v);
      else if (Array.isArray(v)) for (const x of v) headers.append(k, x);
    return withClientAddress(
      new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
        method: req.method,
        headers,
        body: body as BodyInit | undefined,
      }),
      peerOf(req),
    );
  };

  /** A request the Worker threw on (or the node could not hand it): logged, and workerd's 500. */
  const failed = (req: IncomingMessage, res: ServerResponse, e: unknown) => {
    o.log(`cellb serve: ${req.method} ${req.url}: ${(e as Error)?.stack ?? e}`);
    sendInternalError(req, res);
  };

  /**
   * One request, to the Worker. Leaving, the answer says `Connection: close`, whatever the
   * Worker's says (workerd's draining server); so does one that `closes` its connection.
   */
  const serve = async (
    req: IncomingMessage,
    res: ServerResponse,
    { readBody = true, closes = false } = {},
  ) => {
    let answer: Response;
    try {
      const hasBody = readBody && req.method !== "GET" && req.method !== "HEAD";
      const chunks: Buffer[] = [];
      // Read whole: a stream the handler cancels unread can crash Node's adapter.
      if (hasBody) for await (const c of req) chunks.push(c as Buffer);
      // Its signal aborts when the client goes away first (workerd's `enable_request_signal`).
      answer = await o.ingress(
        withClientSignal(
          toRequest(req, hasBody ? new Uint8Array(Buffer.concat(chunks)) : undefined),
          res,
        ),
      );
    } catch (e) {
      return failed(req, res, e);
    }
    await sendAnswer(req, res, answer, leaving || closes);
  };

  /**
   * Each connection's wait for a request's head (`HEAD_TIMEOUT_MS`, kj-hyper's): from its start,
   * and again once its last answer is done, unless it carries a WebSocket. A head that came stops
   * it; the bytes of one that has not ended do not.
   */
  const waits = new Map<Socket, { timer?: ReturnType<typeof setTimeout>; answering: number }>();
  const waitOf = (s: Socket) => {
    let w = waits.get(s);
    if (!w) {
      w = { answering: 0 };
      waits.set(s, w);
      s.once("close", () => {
        clearTimeout(waits.get(s)?.timer);
        waits.delete(s);
      });
    }
    return w;
  };
  const awaitHead = (s: Socket) => {
    const w = waitOf(s);
    clearTimeout(w.timer);
    w.timer = undefined;
    if (s.destroyed || upgraded.has(s) || w.answering > 0) return;
    w.timer = setTimeout(() => s.destroy(), HEAD_TIMEOUT_MS);
    w.timer.unref?.();
  };
  const headCame = (s: Socket) => {
    const w = waitOf(s);
    clearTimeout(w.timer);
    w.timer = undefined;
  };

  // Only a WebSocket upgrade is handed over as one: Node reads any other as a plain request.
  const server = createServer(
    { shouldUpgradeCallback: isWebSocketUpgrade },
    async (req: IncomingMessage, res: ServerResponse) => {
      inFlight++;
      const socket = req.socket;
      headCame(socket);
      waitOf(socket).answering++;
      // Leaving, a connection ends after its answer, one already under way included.
      res.once("finish", () => {
        if (leaving && !socket.destroyed) socket.destroySoon();
      });
      res.once("close", () => {
        inFlight--;
        waitOf(socket).answering--;
        awaitHead(socket);
        done();
      });
      await serve(req, res);
    },
  );
  servesAsWorkerd(server);
  // Node's own wait for the next request (`keepAliveTimeout`, 5 s) is not kj-hyper's: `waits`.
  server.keepAliveTimeout = 0;
  server.on("connection", (s: Socket) => {
    if (!sockets.has(s)) {
      sockets.add(s);
      s.once("close", () => sockets.delete(s));
    }
    awaitHead(s);
  });

  /**
   * Writes an answer to an upgrade request on the socket Node handed over, as any other answer.
   * Then the connection goes on serving requests, as workerd's does, the bytes that came after
   * the request (`head`) first, unless the answer closes it.
   */
  const answerOn = async (
    req: IncomingMessage,
    socket: Socket,
    head: Buffer,
    write: (res: ServerResponse) => unknown,
    closes = false,
  ) => {
    inFlight++;
    upgraded.delete(socket);
    const res = new ServerResponse(req);
    try {
      res.assignSocket(socket);
      await write(res);
      if (!res.writableFinished && !res.destroyed)
        await new Promise((r) => {
          res.once("finish", r);
          res.once("close", r);
        });
      res.detachSocket(socket);
      if (socket.destroyed) return;
      if (closes || leaving || closesAfter(res)) return void socket.destroySoon();
      if (head.length) socket.unshift(head);
      server.emit("connection", socket);
    } finally {
      inFlight--;
      done();
    }
  };

  // A 101 carries the Worker's headers, its subprotocol among them: `ws` picks none itself. Its
  // head is kj-hyper's: the handshake's own headers in its order, then the Worker's, their values
  // the bytes they hold (statewalker/cellb.dev#576).
  const handshakes = new WeakMap<IncomingMessage, { socket: Socket; lines: string[] }>();
  const { WebSocketServer } = await import("ws");
  const onHeaders = (lines: string[], req: IncomingMessage) => {
    const worker = handshakes.get(req);
    const accept = lines.filter((l) => l.toLowerCase().startsWith("sec-websocket-accept:"));
    lines.splice(1, lines.length - 1, "Connection: Upgrade", "Upgrade: websocket", ...accept);
    if (!worker) return;
    lines.push(...worker.lines);
    writeNextAsLatin1(worker.socket);
  };
  // One server for each largest message a Worker's end takes (statewalker/cellb.dev#580). Text
  // that is not UTF-8 is taken, as kj-http takes it (the Worker gets U+FFFD in it).
  const servers = new Map<number, InstanceType<typeof WebSocketServer>>();
  const wss = (maxPayload: number) => {
    let server = servers.get(maxPayload);
    if (!server) {
      server = new WebSocketServer({
        noServer: true,
        handleProtocols: () => false,
        maxPayload,
        skipUTF8Validation: true,
      });
      server.on("headers", onHeaders);
      servers.set(maxPayload, server);
    }
    return server;
  };
  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    headCame(socket);
    // A Node without `shouldUpgradeCallback` (before 22.21 and 24.9) hands over every upgrade:
    // another than a WebSocket's is a plain request, its body unread (Node did not parse it), on
    // a connection that closes after its answer.
    if (!isWebSocketUpgrade(req))
      return void answerOn(
        req,
        socket,
        NO_BYTES,
        (res) => serve(req, res, { readBody: false, closes: true }),
        true,
      );
    upgraded.add(socket);
    socket.once("close", () => {
      upgraded.delete(socket);
      done();
    });
    const protocols = req.headers["sec-websocket-protocol"] as string | undefined;
    void bridgeUpgrade(
      wss,
      req,
      socket,
      head,
      async () => {
        const answer = await o.upgrade(
          withUpgrade(
            toRequest(req),
            String(req.headers.upgrade),
            protocols ? { "Sec-WebSocket-Protocol": protocols } : undefined,
          ),
        );
        if (answer.status === 101) handshakes.set(req, { socket, lines: handshakeLines(answer) });
        return answer;
      },
      (e) => answerOn(req, socket, head, (res) => failed(req, res, e)),
      (refusal) => answerOn(req, socket, head, (res) => sendAnswer(req, res, refusal, leaving)),
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, o.host, () => resolve());
  });
  const bound = (server.address() as { port: number }).port;
  let closing: Promise<void> | undefined;
  return {
    url: `http://${o.host.includes(":") ? `[${o.host}]` : o.host}:${bound}`,
    close: () =>
      (closing ??= (async () => {
        leaving = true;
        const listening = new Promise<void>((r) =>
          NetServer.prototype.close.call(server, () => r()),
        );
        // A request a client sent on a kept-alive connection just before the leave began is
        // still on its way: a celld-format node keeps its connections a moment (http.Server's
        // close() drops the idle ones at once, resetting it), every answer meanwhile closing its
        // connection.
        if (o.lingerMs && sockets.size > 0)
          await new Promise((r) => setTimeout(r, Math.min(o.lingerMs ?? 0, drainMs)));
        // http.Server's own close(): drops the idle connections and stops its connection timer
        server.close();
        if (inFlight > 0 || upgraded.size > 0)
          await new Promise<void>((r) => {
            settled = r;
            setTimeout(r, drainMs).unref?.();
          });
        server.closeAllConnections?.();
        for (const server of servers.values()) for (const c of server.clients) c.terminate();
        for (const u of upgraded) u.destroy();
        await listening;
      })()),
  };
}
