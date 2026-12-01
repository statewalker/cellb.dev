/**
 * workerd's cluster port on Node (workerd `server/server/cluster.rs`): HTTP/1.1, where a
 * `CONNECT` whose `cf-cluster-auth` carries a MAC with the cluster key opens one Cap'n Proto RPC
 * session (rpc.ts) between two instances, and `GET /ready` answers whether the instance serves.
 *
 *   cf-cluster-auth: <node>.<ms>.<nonce>.<hex HMAC-SHA-256(key, "workerd cluster connect v2\n
 *                     <node>\n<address dialed>\n<ms>\n<nonce>")>
 *
 * `node` is the instance dialed, so a CONNECT is bound to one target; `ms` must be within 30 s
 * of the receiver's clock, and a nonce is accepted once.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { type Client, RpcConnection } from "./rpc.js";

const AUTH_HEADER = "cf-cluster-auth";
const AUTH_WINDOW_MS = 30_000;
const TUNNEL_TIMEOUT_MS = 5_000;
const isNodeId = (s: string) => /^[0-9a-f]{32}$/.test(s);
const debug = (m: string) => {
  if ((globalThis as { process?: { env?: Record<string, string> } }).process?.env?.CELLB_PEER_DEBUG)
    console.error(`cellb cluster port: ${m}`);
};

const mac = (key: string, node: string, target: string, ms: number, nonce: string) =>
  createHmac("sha256", Buffer.from(key, "utf8"))
    .update(`workerd cluster connect v2\n${node}\n${target}\n${ms}\n${nonce}`)
    .digest();

/** The auth header of a CONNECT to instance `node` dialed at `target`. */
export function connectAuth(key: string, node: string, target: string, now = Date.now()) {
  if (!isNodeId(node)) throw new Error(`${node} is not a workerd instance id`);
  const nonce = randomBytes(16).toString("hex");
  return `${node}.${now}.${nonce}.${mac(key, node, target, now, nonce).toString("hex")}`;
}

/** An RPC session over a socket. */
export function sessionOver(socket: Socket, bootstrap?: Client): RpcConnection {
  const conn = new RpcConnection({
    bootstrap,
    trace: (globalThis as { process?: { env?: Record<string, string> } }).process?.env
      ?.CELLB_PEER_DEBUG
      ? (m) => console.error(`cellb rpc ${m}`)
      : undefined,
    write: (b) => {
      if (!socket.destroyed) socket.write(b);
    },
    onClose: () => socket.destroy(),
  });
  socket.on("data", (d: Buffer) => conn.feed(new Uint8Array(d.buffer, d.byteOffset, d.byteLength)));
  socket.on("close", () => conn.close());
  socket.on("error", () => conn.close());
  return conn;
}

/** Opens a session to the instance `node` at `address` (`host:port`). */
export async function dialPeer(o: {
  address: string;
  node: string;
  key: string;
  bootstrap?: Client;
}): Promise<RpcConnection> {
  const i = o.address.lastIndexOf(":");
  const host = o.address.slice(0, i).replace(/^\[|\]$/g, "");
  const port = Number(o.address.slice(i + 1));
  const socket = connect(port, host);
  socket.setNoDelay(true);
  const timer = setTimeout(
    () => socket.destroy(new Error("no answer to CONNECT")),
    TUNNEL_TIMEOUT_MS,
  );
  try {
    await new Promise<void>((res, rej) => socket.once("connect", res).once("error", rej));
    const auth = connectAuth(o.key, o.node, o.address);
    socket.write(
      `CONNECT cluster:1 HTTP/1.1\r\nhost: cluster:1\r\n${AUTH_HEADER}: ${auth}\r\n\r\n`,
    );
    let head = Buffer.alloc(0);
    while (head.indexOf("\r\n\r\n") < 0) {
      if (head.length > 4096) throw new Error("response head too long");
      const chunk: Buffer = await new Promise((res, rej) => {
        socket.once("data", res);
        socket.once("error", rej);
        socket.once("close", () => rej(new Error("closed during CONNECT")));
      });
      head = Buffer.concat([head, chunk]);
    }
    const end = head.indexOf("\r\n\r\n") + 4;
    const status = head.subarray(0, head.indexOf("\r\n")).toString();
    if (!status.startsWith("HTTP/1.1 200")) throw new Error(`refused: ${status}`);
    const conn = sessionOver(socket, o.bootstrap);
    if (end < head.length) conn.feed(new Uint8Array(head.subarray(end)));
    return conn;
  } catch (e) {
    socket.destroy();
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export interface ClusterPort {
  /** The `host:port` it listens on. */
  address: string;
  /** Whether `GET /ready` answers 200. */
  ready: boolean;
  close(): Promise<void>;
}

/**
 * Accepts peers' sessions: a CONNECT for this instance with a valid MAC gets `bootstrap` (a
 * `WorkerdDebugPort`); anything else is refused.
 */
export async function startClusterPort(o: {
  node: string;
  key: string;
  /** The address peers dial (the CONNECT's MAC is bound to it); default the listener's. */
  advertise?: string;
  host?: string;
  port?: number;
  bootstrap: () => Client;
}): Promise<ClusterPort> {
  // workerd peers dial only instance ids (16 bytes, hex).
  if (!isNodeId(o.node)) throw new Error(`${o.node} is not a workerd instance id (32 hex digits)`);
  const nonces = new Map<string, number>();
  const sockets = new Set<Socket>();
  let advertise = o.advertise ?? "";
  const port: ClusterPort = {
    address: "",
    ready: true,
    close: () =>
      new Promise((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
  const server: Server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/ready") {
      res.writeHead(port.ready ? 200 : 503).end(port.ready ? "OK" : "not ready");
      return;
    }
    res.writeHead(404).end();
  });
  server.on("connect", (req, socket: Socket, head: Buffer) => {
    const refuse = (status: string, why = "") => {
      debug(`refused a CONNECT (${why})`);
      socket.end(`HTTP/1.1 ${status}\r\ncontent-length: 0\r\n\r\n`);
    };
    const auth = String(req.headers[AUTH_HEADER] ?? "");
    const parts = auth.split(".");
    const [node, ms, nonce, tag] = parts;
    const now = Date.now();
    for (const [n, at] of nonces) if (now - at > 2 * AUTH_WINDOW_MS) nonces.delete(n);
    // `<node>.<ms>.<nonce>.<hex MAC>`, nothing more (workerd's check_connect_auth).
    if (
      parts.length !== 4 ||
      !isNodeId(node) ||
      !/^[0-9a-f]+$/.test(nonce ?? "") ||
      !/^[0-9a-f]{64}$/.test(tag ?? "")
    )
      return refuse("403 Forbidden", "malformed");
    if (node !== o.node || nonces.has(nonce))
      return refuse("403 Forbidden", `for ${node}, this is ${o.node}`);
    if (!/^\d+$/.test(ms) || Math.abs(now - Number(ms)) > AUTH_WINDOW_MS)
      return refuse("403 Forbidden", "clock");
    const want = mac(o.key, node, advertise, Number(ms), nonce);
    const got = Buffer.from(tag, "hex");
    if (got.length !== want.length || !timingSafeEqual(got, want))
      return refuse("403 Forbidden", `MAC (bound to ${advertise})`);
    debug(`accepted a session from ${req.socket.remoteAddress}`);
    nonces.set(nonce, now);
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setNoDelay(true);
    socket.write("HTTP/1.1 200 OK\r\n\r\n");
    const conn = sessionOver(socket, o.bootstrap());
    if (head.length) conn.feed(new Uint8Array(head));
  });
  await new Promise<void>((r) => server.listen(o.port ?? 0, o.host ?? "127.0.0.1", r));
  const a = server.address() as { address: string; port: number };
  port.address = `${a.address.includes(":") ? `[${a.address}]` : a.address}:${a.port}`;
  if (!advertise) advertise = port.address;
  return port;
}
