/**
 * The relay (relay.ts) on Node: it lets a node without sockets (a browser, a worker) be a node of
 * a workerd cluster by piping its sessions to TCP. It holds no key: the CONNECT's MAC is made and
 * checked by that node itself (connect.ts).
 *
 * - `serveClusterRelay(pipe)`: the relay over any webrun-rpc message pipe (a MessagePort, a
 *   worker_threads port, a webrun-streams-ws WebSocket target…).
 * - `attachClusterBridge(server)`: the relay for browsers, as a WebSocket at `path` (default
 *   `/cluster`) on an HTTP server.
 *
 * Only targets `allow` accepts are dialed: by default loopback and private addresses, the
 * addresses cluster nodes listen on. Browsers apply no CORS to WebSockets, so a page of any site
 * could otherwise open them: a browser's upgrade is refused unless its `Origin` is this server's
 * own (its `Host`) or one of `origins`. Clients that send no `Origin` (not browsers) pass. And
 * every upgrade must name this server by a name it knows (`Host`: loopback, the bound `host`, or
 * one of `hosts`): a page whose DNS name was rebound to this machine sends its own name.
 */
import type { IncomingMessage, Server } from "node:http";
import { connect, createServer, isIP, type Server as NetServer, type Socket } from "node:net";
import type { Duplex as NodeDuplex } from "node:stream";
import {
  duplexOverPort,
  type MessageTarget,
  overPipe,
  type PortMux,
  serveDuplexOverPort,
} from "@statewalker/webrun-rpc";
import { messageTargetOverWebSocket } from "@statewalker/webrun-streams-ws";
import { WebSocketServer } from "ws";
import type { ByteStream } from "./connect.js";
import {
  byteStreamDuplex,
  duplexByteStream,
  joinStreams,
  onPipeEnd,
  RELAY_KEEPALIVE_MS,
  type RelayCodec,
  relayCodec,
} from "./relay.js";

const privateHost = (host: string) => {
  const h = host.replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1") return true;
  if (isIP(h) === 4) {
    const [a, b] = h.split(".").map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168);
  }
  return isIP(h) === 6 && /^f[cd]/i.test(h);
};
const split = (target: string) => {
  const i = target.lastIndexOf(":");
  return { host: target.slice(0, i).replace(/^\[|\]$/g, ""), port: Number(target.slice(i + 1)) };
};

/** A TCP socket as a byte stream. */
function socketStream(socket: Socket): ByteStream {
  socket.setNoDelay(true);
  const closes: (() => void)[] = [];
  let closed = false;
  const end = () => {
    if (closed) return;
    closed = true;
    for (const c of closes.splice(0)) c();
  };
  socket.on("close", end);
  socket.on("error", () => socket.destroy());
  return {
    write: (b) => {
      if (!socket.destroyed) socket.write(b);
    },
    onData: (cb) => socket.on("data", (d: Buffer) => cb(new Uint8Array(d))),
    onClose: (cb) => (closed ? cb() : closes.push(cb)),
    close: () => socket.destroy(),
  };
}

export interface RelayOptions {
  /** The interface listening ports open on (default 127.0.0.1); also what they advertise. */
  host?: string;
  /** Which `host:port` targets may be dialed. */
  allow?: (target: string) => boolean;
  /** Ports open at once for nodes on this relay: per pipe, or across a bridge's (default 16). */
  maxListeners?: number;
  /** The keepalive ping period of each pipe's multiplexer, in ms (default 5 s). */
  keepaliveMs?: number;
  /**
   * The envelopes' codec (`relayCodec`): msgpack by default; `"structured"` on a MessagePort
   * whose other end, `relayTransport`, asks for it too.
   */
  codec?: RelayCodec;
}

/**
 * Serves the relay's end of one node's pipe (relay.ts): dials its sessions out, opens ports for
 * it and hands it the peers that connect. Resolves to a teardown.
 */
export async function serveClusterRelay(
  pipe: MessageTarget,
  o: RelayOptions & {
    /** Counted against `maxListeners` together (a bridge's pipes share one). */
    listeners?: Set<NetServer>;
  } = {},
): Promise<{ close(): Promise<void>; readonly closed: Promise<void> }> {
  const host = o.host ?? "127.0.0.1";
  const allow = o.allow ?? ((t: string) => privateHost(split(t).host));
  const maxListeners = o.maxListeners ?? 16;
  const listeners = o.listeners ?? new Set<NetServer>();
  const mine = new Set<NetServer>();
  let closedResolve!: () => void;
  const closed = new Promise<void>((r) => {
    closedResolve = r;
  });
  const sockets = new Set<Socket>();
  const track = (s: Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    return s;
  };
  let mux: PortMux | undefined;
  let done = false;
  const teardown = async () => {
    if (done) return;
    done = true;
    for (const l of mine) {
      l.close();
      listeners.delete(l);
    }
    mine.clear();
    for (const s of sockets) s.destroy();
    await mux?.close().catch(() => {});
    closedResolve();
  };
  mux = await overPipe(pipe, {
    codec: relayCodec(o.codec),
    side: "responder",
    keepalive: { intervalMs: o.keepaliveMs ?? RELAY_KEEPALIVE_MS },
  })((port, meta) => {
    const m = meta as { kind?: string; target?: string } | undefined;
    const options = { maxMessageSize: mux?.maxMessageSize };
    if (m?.kind === "hold") {
      // The node's end of the pipe: when it ends, the node is gone.
      serveDuplexOverPort(
        port,
        byteStreamDuplex((s) => s.onClose(() => void teardown())),
        options,
      );
      return true;
    }
    if (m?.kind === "dial") {
      const target = String(m.target ?? "");
      if (!/^.+:\d+$/.test(target) || !allow(target)) return false;
      const { host: h, port: p } = split(target);
      serveDuplexOverPort(
        port,
        byteStreamDuplex((s) => joinStreams(s, socketStream(track(connect(p, h))))),
        options,
      );
      return true;
    }
    if (m?.kind === "listen") {
      if (listeners.size >= maxListeners) return false;
      const tcp = createServer((socket) => {
        track(socket);
        socket.pause();
        if (!mux) return void socket.destroy();
        void mux
          .openPort({ kind: "session" })
          .then((p) => {
            joinStreams(duplexByteStream(duplexOverPort(p, options)), socketStream(socket));
            socket.resume();
          })
          .catch(() => socket.destroy());
      });
      listeners.add(tcp);
      mine.add(tcp);
      serveDuplexOverPort(
        port,
        byteStreamDuplex((control) => {
          tcp.listen(0, host, () => {
            const a = tcp.address() as { port: number };
            control.write(
              new TextEncoder().encode(`${host.includes(":") ? `[${host}]` : host}:${a.port}`),
            );
          });
          control.onClose(() => {
            tcp.close();
            listeners.delete(tcp);
            mine.delete(tcp);
          });
        }),
        options,
      );
      return true;
    }
    return false;
  });
  onPipeEnd(pipe, () => void teardown());
  return { close: teardown, closed };
}

export interface ClusterBridge {
  close(): void;
}

/** Serves the relay to browsers: one WebSocket at `path` per node, on `server`'s upgrades. */
export function attachClusterBridge(
  server: Server,
  o: RelayOptions & {
    path?: string;
    /** Page origins allowed besides this server's own (e.g. "https://app.example"). */
    origins?: string[];
    /**
     * Host names this server is reached by besides loopback and `host`: bare names, no port,
     * IPv6 in brackets (e.g. "app.example", "10.0.0.5", "[fd00::5]").
     */
    hosts?: string[];
  } = {},
): ClusterBridge {
  const path = (o.path ?? "/cluster").replace(/\/$/, "");
  const host = o.host ?? "127.0.0.1";
  const wss = new WebSocketServer({ noServer: true });
  const relays = new Set<{ close(): Promise<void> }>();
  const listeners = new Set<NetServer>(); // maxListeners across every node's pipe
  const knownHosts = new Set(
    [
      "localhost",
      "127.0.0.1",
      "[::1]",
      host.includes(":") ? `[${host}]` : host,
      ...(o.hosts ?? []),
    ].map((h) => h.toLowerCase()),
  );
  const hostKnown = (req: IncomingMessage) => {
    try {
      return knownHosts.has(new URL(`http://${req.headers.host ?? ""}`).hostname.toLowerCase());
    } catch {
      return false;
    }
  };
  const originAllowed = (req: IncomingMessage) => {
    if (!hostKnown(req)) return false; // DNS rebinding: another site's name for this machine
    const origin = req.headers.origin;
    if (!origin) return true; // not a browser
    if (o.origins?.includes(origin)) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  };

  const onUpgrade = (req: IncomingMessage, raw: NodeDuplex, head: Buffer) => {
    const url = new URL(req.url ?? "/", "http://bridge");
    if (url.pathname !== path) return; // someone else's upgrade
    if (!originAllowed(req)) {
      raw.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, raw, head, (ws) => {
      ws.binaryType = "nodebuffer";
      void serveClusterRelay(messageTargetOverWebSocket(ws as never).target as never, {
        ...o,
        codec: "msgpack", // a WebSocket carries bytes
        listeners,
      }).then((relay) => {
        relays.add(relay);
        ws.on("close", () => {
          relays.delete(relay);
          void relay.close();
        });
      });
    });
  };
  server.on("upgrade", onUpgrade);
  return {
    close() {
      server.off("upgrade", onUpgrade);
      for (const r of relays) void r.close();
      relays.clear();
      for (const c of wss.clients) c.terminate();
      wss.close();
    },
  };
}
