/**
 * A relay that lets a runtime without sockets (a browser) be a node of a workerd cluster: it
 * pipes WebSockets to TCP and holds no key, since the CONNECT's MAC is made and checked by the
 * browser itself (connect.ts). On an HTTP server, under `path` (default `/cluster`):
 *
 *   WS <path>/dial?target=<host:port>   a TCP connection to a peer's cluster port, piped
 *   WS <path>/listen                    a TCP port opened for this browser node: the first message
 *                                       is {"address": "<host:port>"} (to advertise); then
 *                                       {"incoming": "<id>"} for each peer that connects
 *   WS <path>/accept?id=<id>            that peer's connection, piped (its CONNECT included)
 *
 * Only targets `allow` accepts are dialed: by default loopback and private addresses, the
 * addresses cluster nodes listen on. Browsers apply no CORS to WebSockets, so a page of any site
 * could otherwise open them: a browser's upgrade is refused unless its `Origin` is this server's
 * own (its `Host`) or one of `origins`. Clients that send no `Origin` (not browsers) pass. And
 * every upgrade must name this server by a name it knows (`Host`: loopback, the bound `host`, or
 * one of `hosts`): a page whose DNS name was rebound to this machine sends its own name.
 */
import { randomBytes } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import { connect, createServer, isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { type WebSocket, WebSocketServer } from "ws";

const PENDING_MS = 10_000;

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

/** Pipes a WebSocket and a socket both ways; either closing closes the other. */
function pipe(ws: WebSocket, socket: Socket) {
  socket.setNoDelay(true);
  socket.on("data", (d: Buffer) => ws.readyState === ws.OPEN && ws.send(d));
  ws.on("message", (d: Buffer) => !socket.destroyed && socket.write(d));
  const end = () => {
    socket.destroy();
    ws.close();
  };
  socket.on("close", end);
  socket.on("error", end);
  ws.on("close", end);
  ws.on("error", end);
}

export interface ClusterBridge {
  close(): void;
}

/** Serves the relay on `server`'s WebSocket upgrades under `path`. */
export function attachClusterBridge(
  server: Server,
  o: {
    path?: string;
    /** The interface listening ports open on (default 127.0.0.1); also what they advertise. */
    host?: string;
    /** Which `host:port` targets may be dialed. */
    allow?: (target: string) => boolean;
    /** Page origins allowed besides this server's own (e.g. "https://app.example"). */
    origins?: string[];
    /**
     * Host names this server is reached by besides loopback and `host`: bare names, no port,
     * IPv6 in brackets (e.g. "app.example", "10.0.0.5", "[fd00::5]").
     */
    hosts?: string[];
    /** Ports open at once for browser nodes (default 16). */
    maxListeners?: number;
  } = {},
): ClusterBridge {
  const path = (o.path ?? "/cluster").replace(/\/$/, "");
  const host = o.host ?? "127.0.0.1";
  const allow = o.allow ?? ((t: string) => privateHost(split(t).host));
  const wss = new WebSocketServer({ noServer: true });
  const maxListeners = o.maxListeners ?? 16;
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
  const pending = new Map<string, Socket>();
  const listeners = new Set<import("node:net").Server>();

  const onUpgrade = (req: IncomingMessage, raw: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? "/", "http://bridge");
    if (!url.pathname.startsWith(`${path}/`)) return; // someone else's upgrade
    const op = url.pathname.slice(path.length + 1);
    if (!originAllowed(req) || (op === "listen" && listeners.size >= maxListeners)) {
      raw.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, raw, head, (ws) => {
      ws.binaryType = "nodebuffer";
      if (op === "dial") {
        const target = url.searchParams.get("target") ?? "";
        if (!/^.+:\d+$/.test(target) || !allow(target)) return ws.close(1008, "target refused");
        const { host: h, port } = split(target);
        pipe(ws, connect(port, h));
      } else if (op === "listen") {
        const tcp = createServer((socket) => {
          const id = randomBytes(16).toString("hex");
          socket.pause();
          pending.set(id, socket);
          setTimeout(() => {
            if (pending.delete(id)) socket.destroy();
          }, PENDING_MS).unref();
          ws.send(JSON.stringify({ incoming: id }));
        });
        listeners.add(tcp);
        tcp.listen(0, host, () => {
          const a = tcp.address() as { port: number };
          ws.send(
            JSON.stringify({ address: `${host.includes(":") ? `[${host}]` : host}:${a.port}` }),
          );
        });
        ws.on("close", () => {
          tcp.close();
          listeners.delete(tcp);
        });
      } else if (op === "accept") {
        const socket = pending.get(url.searchParams.get("id") ?? "");
        if (!socket) return ws.close(1008, "no such connection");
        pending.delete(url.searchParams.get("id") ?? "");
        pipe(ws, socket);
        socket.resume();
      } else ws.close(1008, "unknown operation");
    });
  };
  server.on("upgrade", onUpgrade);
  return {
    close() {
      server.off("upgrade", onUpgrade);
      for (const s of pending.values()) s.destroy();
      pending.clear();
      for (const l of listeners) l.close();
      for (const c of wss.clients) c.terminate();
      wss.close();
    },
  };
}
