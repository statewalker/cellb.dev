import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Server as NetServer } from "node:net";
import type { Duplex } from "node:stream";
import { type ObjectStore, PreconditionFailedError } from "../bucket/object-store.js";
import { toAnotherNode } from "../core/handles.js";
import { DurableObjectRoutingError } from "../core/object-host.js";
import type { CellRuntime } from "../core/runtime.js";
import { deserialize, serialize } from "../v8/serialize.js";
import {
  cellSocket,
  disconnect,
  failCellSocket,
  offeredProtocols,
  passClose,
} from "../ws/cell-socket.js";
import {
  CellsResponse,
  type CfWebSocket,
  WEBSOCKET_MAX_MESSAGE_SIZE,
  WebSocketPair,
} from "../ws/server.js";
import { withUpgrade } from "../ws/upgrade.js";
import { hostResponse, incomingRequest, wireReason } from "../ws/workers-fetch.js";

export { cellSocket, offeredProtocols };

import type { LogFollower } from "./log-follower.js";

/**
 * celld's peer protocol (peer_auth.rs, main/peer_tunnel.rs, protocol 5) for a cellb node
 * hosted in Node, so celld nodes can route a cell's requests to it when it owns the cell.
 *
 * Authentication: every peer request carries an HMAC-SHA-256 over
 *   "cells-peer-request-v1\n5\n<method>\n<path?query>\n<sha256(body)>\n<source>\n<target>\n<ts>\n<nonce>"
 * keyed by the fleet secret in `fleet/peer-auth.json`, with headers x-cells-peer-{version,
 * source,target,timestamp,nonce,body-sha256,signature}; ±30 s clock window, nonce replay cache,
 * and the target must be this node.
 *
 * Tunnel: `GET /peer/tunnel` with `Upgrade: celld-tunnel` (kind `do` or `rpc`) is answered with
 * 101; then the connection carries plain HTTP/1.1 requests, one call each, with control headers
 * x-cells-scope (the cell, "<Class>:<idhex>"), x-cells-do-name, x-cells-request-id:
 *   do  — the application request as is; the reply streams back.
 *   rpc — POST, method in x-cells-rpc-method, arguments V8-serialized (an array) or JSON; the
 *         reply is the V8-serialized result, or a tagged error (0, then [error, props]).
 * A cell this node does not own answers 409 with `x-cells-route-error: stale-owner`, so celld
 * re-resolves the owner.
 */
const PROTOCOL = "5";
/** How long a closing peer server keeps its open tunnels for calls already sent on them. */
const LINGER_MS = 500;
const DOMAIN = "cells-peer-request-v1";
const CLOCK_WINDOW_MS = 30_000;
const PEER_HEADERS = {
  version: "x-cells-peer-version",
  source: "x-cells-peer-source",
  target: "x-cells-peer-target",
  timestamp: "x-cells-peer-timestamp",
  nonce: "x-cells-peer-nonce",
  bodySha: "x-cells-peer-body-sha256",
  signature: "x-cells-peer-signature",
} as const;
const CONTROL = [
  "x-cells-scope",
  "x-cells-do-name",
  "x-cells-request-id",
  "x-cells-capacity-handoff",
];

const PEER_AUTH_KEY = "fleet/peer-auth.json";

/**
 * The fleet's peer secret, `fleet/peer-auth.json`. A bucket without one gets one, as celld's
 * first node creates it: a create-only write, so nodes starting at once all end up with the
 * record that landed first.
 */
export async function loadPeerKey(store: ObjectStore): Promise<Uint8Array> {
  let o = await store.get(PEER_AUTH_KEY);
  if (!o) {
    const body = new TextEncoder().encode(
      JSON.stringify({ version: 1, key: randomBytes(32).toString("hex") }),
    );
    try {
      await store.put(
        PEER_AUTH_KEY,
        body,
        { ifNoneMatch: "*" },
        { contentType: "application/json" },
      );
    } catch (e) {
      if (!(e instanceof PreconditionFailedError)) throw e; // another node created it first
    }
    o = await store.get(PEER_AUTH_KEY);
    if (!o) throw new Error("the fleet's peer authentication secret could not be created");
  }
  const { version, key } = JSON.parse(new TextDecoder().decode(o.body)) as {
    version: number;
    key: string;
  };
  if (version !== 1 || !/^[0-9a-f]{64}$/.test(key))
    throw new Error("unexpected fleet/peer-auth.json");
  return Uint8Array.from(Buffer.from(key, "hex"));
}

const sha256hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const mac = (
  key: Uint8Array,
  c: {
    method: string;
    path: string;
    bodySha: string;
    source: string;
    target: string;
    ts: string;
    nonce: string;
  },
) =>
  createHmac("sha256", key)
    .update(
      `${DOMAIN}\n${PROTOCOL}\n${c.method}\n${c.path}\n${c.bodySha}\n${c.source}\n${c.target}\n${c.ts}\n${c.nonce}`,
    )
    .digest();

/** Headers that sign one peer request from `source` to `target`. */
export function signPeerRequest(
  key: Uint8Array,
  source: string,
  target: string,
  method: string,
  pathAndQuery: string,
  body: Uint8Array = new Uint8Array(),
) {
  const ts = String(Date.now());
  const nonce = randomBytes(16).toString("hex");
  const bodySha = sha256hex(body);
  const signature = mac(key, {
    method,
    path: pathAndQuery,
    bodySha,
    source,
    target,
    ts,
    nonce,
  }).toString("hex");
  return {
    [PEER_HEADERS.version]: PROTOCOL,
    [PEER_HEADERS.source]: source,
    [PEER_HEADERS.target]: target,
    [PEER_HEADERS.timestamp]: ts,
    [PEER_HEADERS.nonce]: nonce,
    [PEER_HEADERS.bodySha]: bodySha,
    [PEER_HEADERS.signature]: signature,
  };
}

/** celld's verification; returns a status and message on failure. */
export function verifyPeerRequest(
  key: Uint8Array,
  self: string,
  method: string,
  pathAndQuery: string,
  headers: Record<string, string | string[] | undefined>,
  body: Uint8Array,
  seen: Map<string, number>,
): { status: number; message: string; stale?: boolean } | undefined {
  const h = (n: string) => (typeof headers[n] === "string" ? (headers[n] as string) : undefined);
  const version = h(PEER_HEADERS.version);
  if (version === undefined) return { status: 401, message: "peer authentication failed" };
  if (version !== PROTOCOL)
    return { status: 426, message: "peer protocol version is incompatible" };
  const [source, target, ts, nonce, bodySha, signature] = [
    PEER_HEADERS.source,
    PEER_HEADERS.target,
    PEER_HEADERS.timestamp,
    PEER_HEADERS.nonce,
    PEER_HEADERS.bodySha,
    PEER_HEADERS.signature,
  ].map(h);
  if (!source || !target || !ts || !nonce || !bodySha || !signature)
    return { status: 401, message: "peer authentication failed" };
  const now = Date.now();
  if (!/^\d+$/.test(ts) || Math.abs(now - Number(ts)) > CLOCK_WINDOW_MS)
    return { status: 401, message: "peer authentication failed" };
  if (
    sha256hex(body) !== bodySha ||
    !/^[0-9a-f]{32}$/.test(nonce) ||
    !/^[0-9a-f]{64}$/.test(signature)
  )
    return { status: 401, message: "peer authentication failed" };
  const expected = mac(key, { method, path: pathAndQuery, bodySha, source, target, ts, nonce });
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex")))
    return { status: 401, message: "peer authentication failed" };
  if (target !== self)
    return { status: 409, message: "peer request targets a different node session", stale: true };
  for (const [n, t] of seen) if (now - t > 2 * CLOCK_WINDOW_MS) seen.delete(n);
  if (seen.has(nonce)) return { status: 409, message: "peer request replay rejected" };
  seen.set(nonce, now);
  return undefined;
}

const readBody = async (req: IncomingMessage, limit = Number.POSITIVE_INFINITY) => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return new Uint8Array(Buffer.concat(chunks));
};

/** The cell a scope names, as a local stub of this runtime (undefined: not a class we host). */
function stubFor(runtime: CellRuntime, scope: string, name: string | undefined): any {
  // The id is the part after the last colon: a bundled service's storage name has colons of its
  // own (`workerd-state:kv:KVNamespace`, core/workerd-state.ts).
  const m = /^(.+):([0-9a-f]{64})$/.exec(scope);
  if (!m) return undefined;
  const binding = Object.entries(runtime.durableObjectBindings).find(
    ([, cls]) => cls === m[1],
  )?.[0];
  if (!binding) return undefined;
  // This node's cell only: a call forwarded here for a cell another node owns is answered
  // stale-owner (the caller re-resolves), never forwarded again, as celld does.
  const ns = (runtime.localNamespace?.(binding) ?? runtime.env[binding]) as any;
  return name !== undefined ? ns.getByName(name) : ns.get(ns.idFromString(m[2]));
}

/** The call did not run here because this node does not (or no longer) own the cell: a node
 * that is leaving the fleet closed it before the call started, so the caller re-resolves the
 * owner. A call the closing node had started is not one: it may have written. */
const notOwner = (e: unknown) =>
  /owned by another|OwnedElsewhere|lease/i.test(String((e as Error)?.message ?? e)) ||
  (e as Error)?.name === "CellOwnedElsewhereError" ||
  ((e as Error)?.name === "ObjectClosedError" &&
    (e as { notStarted?: boolean }).notStarted === true);

function reply(
  res: ServerResponse,
  status: number,
  headers: Record<string, string>,
  body?: Uint8Array | string,
  reason?: string,
) {
  res.writeHead(status, reason, { [PEER_HEADERS.version]: PROTOCOL, ...headers });
  res.end(body);
}
const stale = (res: ServerResponse) =>
  reply(
    res,
    409,
    { "x-cells-route-error": "stale-owner", "content-type": "text/plain" },
    "stale route",
  );

export interface CelldPeerServer {
  /** host:port celld dials (put it in the node record: celldBucket({ addr })). */
  addr: string;
  close(): Promise<void>;
}

/** RFC 7230 `token`: what a subprotocol name may be. */

/** What bridgeUpgrade needs of a `ws` WebSocketServer (structural: the published declarations
 * must not need `@types/ws`). */
export interface UpgradeServer {
  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    // biome-ignore lint/suspicious/noExplicitAny: a ws WebSocket, kept untyped on purpose
    done: (client: any) => void,
  ): void;
}

/**
 * Watches the frames a client sends on a socket (its raw bytes, before `ws` reads them) for those
 * kj-http refuses by their header, in its order (http.c++ `receive()`): RSV2 or RSV3 set, RSV1 on
 * a control or continuation frame, a control frame over 125 bytes, a payload larger than the
 * room its message has left (`limit` less its earlier fragments; a control frame is counted
 * against it, not taken from it), a continuation frame with no message to continue, a data
 * frame while one is unfinished, a fragmented control frame. `refused` gets the first such frame
 * (kj-http's close code and reason, and how many messages came before it), and the watch ends;
 * so it does at a reserved opcode, which kj-http refuses only once it read the payload, and `ws`
 * at once. Every frame kj-http refuses by its header, `ws` refuses too, but for one: a control
 * frame larger than the room left (`ws` counts only data frames).
 */
function watchFrames(
  limit: number,
  refused: (code: number, reason: string, messages: number) => void,
): (chunk: Buffer) => void {
  const headLength = (h: Buffer) =>
    h.length < 2 ? 2 : 2 + ({ 126: 2, 127: 8 }[h[1] & 0x7f] ?? 0) + (h[1] & 0x80 ? 4 : 0);
  let head = Buffer.alloc(0);
  let skip = 0;
  let room = limit;
  let fragmented = false;
  let messages = 0;
  let done = false;
  return (chunk) => {
    let at = 0;
    while (!done && at < chunk.length) {
      if (skip > 0) {
        const n = Math.min(skip, chunk.length - at);
        skip -= n;
        at += n;
        continue;
      }
      const take = Math.min(headLength(head) - head.length, chunk.length - at);
      head = Buffer.concat([head, chunk.subarray(at, at + take)]);
      at += take;
      if (head.length < headLength(head)) continue;
      const [first, second] = [head[0], head[1]];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const control = opcode >= 8;
      const short = second & 0x7f;
      const length =
        short === 126
          ? BigInt(head.readUInt16BE(2))
          : short === 127
            ? head.readBigUInt64BE(2)
            : BigInt(short);
      head = Buffer.alloc(0);
      const refusal: [number, string] | undefined =
        first & 0x30
          ? [1002, "Received frame had RSV bits 2 or 3 set"]
          : first & 0x40 && (control || opcode === 0)
            ? [1002, "Received frame had RSV1 set on a control or continuation frame"]
            : control && length > 125n
              ? [1002, "Received control frame with payload larger than 125 bytes"]
              : length > BigInt(room)
                ? [1009, `Message is too large: ${length} > ${room}`]
                : opcode === 0 && !fragmented
                  ? [1002, "Unexpected continuation frame"]
                  : !control && opcode !== 0 && fragmented
                    ? [1002, "Missing continuation frame"]
                    : control && !fin
                      ? [1002, "Received fragmented control frame"]
                      : undefined;
      if (refusal) {
        done = true;
        refused(...refusal, messages);
      } else if ((opcode > 2 && opcode < 8) || opcode > 10) done = true;
      else {
        skip = Number(length);
        if (control) continue;
        fragmented = !fin;
        room = fin ? limit : room - skip;
        if (fin) messages++;
      }
    }
  };
}

/** The close code `ws` sent for a frame it refused (its `WS_ERR_*` code). */
const refusalCode = (code: string | undefined): number =>
  code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH" || code === "WS_ERR_UNSUPPORTED_DATA_PAYLOAD_LENGTH"
    ? 1009
    : code === "WS_ERR_INVALID_UTF8"
      ? 1007
      : 1002;

/**
 * Answers a WebSocket upgrade on a Node server with a cell's 101: `open()` asks the runtime (a
 * Request with Upgrade), the cell's WebSocketPair end is bridged to the raw connection, framed
 * by `ws` (the server `wss` gives for the end's `maxMessageSize`, which it takes as its
 * `maxPayload`). `failed` answers an error thrown by `open()`, `refused` an answer other than a
 * 101 with a WebSocket, `broken` a 101 that cannot be bridged (default: as `failed`).
 *
 * A message larger than the end takes from the network is refused as kj-http refuses it: close
 * 1009 `Message is too large: <frame> > <room left>` at the frame whose header goes past the
 * limit, and the end fails with workerd's error (statewalker/cellb.dev#580); so does any other
 * frame `ws` refuses, with its close code and description.
 */
export async function bridgeUpgrade(
  wss: (maxPayload: number) => UpgradeServer,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  open: () => Promise<Response>,
  failed: (e: unknown) => unknown,
  refused: (answer: Response) => unknown,
  broken: (e: unknown) => unknown = failed,
): Promise<void> {
  const protocols = req.headers["sec-websocket-protocol"] as string | undefined;
  let res: Response & { webSocket?: CfWebSocket | null };
  try {
    res = await open();
  } catch (e) {
    await failed(e);
    return;
  }
  if (res.status !== 101 || !res.webSocket) {
    await refused(res);
    return;
  }
  const limit = res.webSocket.maxMessageSize ?? WEBSOCKET_MAX_MESSAGE_SIZE;
  let cell: WebSocket;
  try {
    cell = cellSocket(res as Response & { webSocket: CfWebSocket }, protocols);
  } catch (e) {
    await broken(e);
    return;
  }
  const pending: (string | ArrayBuffer)[] = [];
  let isOpen = false;
  // A frame the socket refused fails the cell's end once the messages before it went there.
  let failure: [code: number, description: string] | undefined;
  const fail = (code: number, description: string) => {
    if (failure) return;
    failure = [code, description];
    if (isOpen) failCellSocket(cell, code, description);
  };
  wss(limit).handleUpgrade(req, socket, head, (client) => {
    // The watch sees each chunk before `ws` does: a frame kj-http refuses is closed at once,
    // with its reason, and fails the end once `ws` has handed on the messages before it (it
    // emits those of a chunk as it reads it), with no message after them. `ws` refuses the frame
    // as well, with an error event of its own, and reads no more (but for a control frame
    // larger than the room left, which it takes: the socket is ended then).
    let refusal: { code: number; reason: string; messages: number } | undefined;
    let messages = 0;
    socket.prependListener(
      "data",
      watchFrames(limit, (code, reason, before) => {
        refusal = { code, reason, messages: before };
        client.close(code, reason);
        setImmediate(() => {
          fail(code, reason);
          socket.end();
        });
      }),
    );
    client.on("error", (e: Error & { code?: string }) =>
      refusal
        ? fail(refusal.code, refusal.reason)
        : fail(refusalCode(e.code), e.message.replace(/^Invalid WebSocket frame: /, "")),
    );
    cell.onopen = () => {
      isOpen = true;
      for (const m of pending.splice(0)) cell.send(m);
      if (failure) failCellSocket(cell, ...failure);
    };
    client.on("message", (data: Buffer, isBinary: boolean) => {
      messages++;
      if (refusal && messages > refusal.messages) return;
      const m = isBinary ? (new Uint8Array(data).buffer as ArrayBuffer) : data.toString();
      if (isOpen) cell.send(m);
      else pending.push(m);
    });
    cell.onmessage = (ev: MessageEvent) =>
      client.send(ev.data instanceof ArrayBuffer ? Buffer.from(ev.data) : ev.data);
    // Each close passes as workerd serve passes it (statewalker/cellb.dev#599): the client's to
    // the Worker's end as it came (passClose), unless a frame the socket refused fails it, and
    // the Worker's end's to the client: a frame without a code goes without one (1005), an end
    // that went away without a close frame (its listener failed it) drops the connection (1006).
    client.on("close", (code: number, reason: Buffer) =>
      refusal ? fail(refusal.code, refusal.reason) : passClose(cell, code, reason.toString()),
    );
    cell.onclose = (ev: CloseEvent) => closeAs(client, ev.code, ev.reason);
  });
}

/**
 * Closes a `ws` connection as workerd closes the one an end it bridges closed with `code`
 * (statewalker/cellb.dev#599): a frame without a code goes without one (1005), an end that went
 * away without a close frame (its listener failed it, 1006) drops the connection.
 */
function closeAs(
  ws: { close(code?: number, reason?: string): void; terminate(): void },
  code: number,
  reason: string,
): void {
  if (code === 1005) ws.close();
  else if (wsSendsCode(code)) ws.close(code, reason);
  // 1006, or a code RFC 6455 reserves (1016–2999, which workerd's end takes and sends as is,
  // and a client fails the connection on): `ws` sends none of them, the connection fails here.
  else ws.terminate();
}

/** The close codes `ws` puts in a close frame (its isValidStatusCode). */
function wsSendsCode(code: number): boolean {
  return (
    (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
    (code >= 3000 && code <= 4999)
  );
}

/**
 * Serves celld's peer tunnel for `runtime` on `host:port` (0: any free port). `node` is this
 * node's name in the fleet (the same as celldBucket's `node`).
 */
export async function startCelldPeerServer(opts: {
  runtime: CellRuntime;
  store: ObjectStore;
  node: string;
  host?: string;
  port?: number;
  /** Answers celld's signed probe (celldBucket(...).probe): `celld diagnose --peer` reaches us. */
  probe?: (challenge: string) => Promise<unknown>;
  /**
   * Serves celld's log tier as a follower (`/peer/log/append`, `/seal`, `/tail`). Without it the
   * routes answer 404, and celld quarantines the node from its ensembles.
   */
  follower?: LogFollower;
}): Promise<CelldPeerServer> {
  const key = await loadPeerKey(opts.store);
  const seen = new Map<string, number>();
  const host = opts.host ?? "127.0.0.1";

  const serveDo = async (req: IncomingMessage, res: ServerResponse) => {
    const scope = String(req.headers["x-cells-scope"] ?? "");
    const name = req.headers["x-cells-do-name"] as string | undefined;
    const stub = stubFor(opts.runtime, scope, name);
    if (!stub) return reply(res, 400, {}, "malformed cell scope");
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers))
      if (typeof v === "string" && !CONTROL.includes(k)) headers.set(k, v);
    const method = req.method ?? "GET";
    const body = method === "GET" || method === "HEAD" ? undefined : await readBody(req);
    const url = /^https?:\/\//.test(req.url ?? "")
      ? (req.url as string)
      : `http://${req.headers.host ?? "cell"}${req.url ?? "/"}`;
    try {
      // The bytes of the object's answer: the UTF-8 of what it set (statewalker/cellb.dev#530).
      const r: Response = hostResponse(
        // A request that arrived: the stub hands a redirect back (statewalker/cellb.dev#532).
        await stub.fetch(incomingRequest(new Request(url, { method, headers, body }))),
      );
      const out: Record<string, string> = {};
      r.headers.forEach((v, k) => {
        if (k !== "content-length" && k !== "transfer-encoding" && k !== "connection") out[k] = v;
      });
      // Its reason phrase as workerd sends it (statewalker/cellb.dev#274).
      reply(res, r.status, out, new Uint8Array(await r.arrayBuffer()), wireReason(r));
    } catch (e) {
      if (notOwner(e)) return stale(res);
      reply(res, 500, { "content-type": "text/plain" }, String((e as Error)?.message ?? e));
    }
  };

  const serveRpc = async (req: IncomingMessage, res: ServerResponse) => {
    const scope = String(req.headers["x-cells-scope"] ?? "");
    const stub = stubFor(opts.runtime, scope, req.headers["x-cells-do-name"] as string | undefined);
    const method = req.headers["x-cells-rpc-method"] as string | undefined;
    if (!stub) return reply(res, 400, {}, "malformed cell scope");
    if (!method) return reply(res, 400, {}, "RPC method header is missing");
    const raw = await readBody(req);
    const structured = req.headers["content-type"] === "application/octet-stream";
    let args: unknown[];
    if (structured) {
      if (raw[0] !== 0xff) return reply(res, 501, {}, "RPC stubs cannot cross to cellb");
      args = deserialize(raw) as unknown[];
    } else args = JSON.parse(new TextDecoder().decode(raw)) as unknown[];
    try {
      const result = await stub[method](...(Array.isArray(args) ? args : [args]));
      if (structured)
        reply(
          res,
          200,
          { "content-type": "application/octet-stream" },
          serialize(toAnotherNode(result)),
        );
      else reply(res, 200, { "content-type": "application/json" }, JSON.stringify(result ?? null));
    } catch (e) {
      if (notOwner(e)) return stale(res);
      if (!structured)
        return reply(
          res,
          500,
          { "content-type": "text/plain" },
          `RPC failed: ${String((e as Error)?.message ?? e)}`,
        );
      // celld's callee exception: tag 0, then [error, own properties incl. name]
      const err = e instanceof Error ? e : new Error(String(e));
      const props = e instanceof Error ? { ...e, name: e.name } : { name: "Error" };
      const sc = serialize([err, props]);
      const tagged = new Uint8Array(sc.length + 1);
      tagged.set(sc, 1);
      reply(res, 200, { "content-type": "application/octet-stream" }, tagged);
    }
  };

  // One inner HTTP/1.1 server per tunnel kind: an upgraded socket becomes its connection.
  // celld's inner RPC requests carry no Host header: Node would answer 400 by default.
  // Calls being served on tunnels: a closing server lets them finish (for a while) first.
  let inFlight = 0;
  let drained: (() => void) | undefined;
  let leaving = false;
  const counted =
    (serve: (q: IncomingMessage, s: ServerResponse) => Promise<void>) =>
    (q: IncomingMessage, s: ServerResponse) => {
      inFlight++;
      // Leaving: answered, and the tunnel closed after it, so the caller does not reuse it.
      if (leaving) s.setHeader("connection", "close");
      s.once("close", () => {
        if (--inFlight === 0) drained?.();
      });
      void serve(q, s);
    };
  const inner = {
    do: createServer({ requireHostHeader: false }, counted(serveDo)),
    rpc: createServer({ requireHostHeader: false }, counted(serveRpc)),
  };
  // Tunnels stay open between calls, so celld (and cellb) callers reuse them; idle ones close.
  for (const s of Object.values(inner)) s.keepAliveTimeout = 60_000;
  // A tunneled WebSocket (celld: the client's own handshake crosses the tunnel and the owner
  // answers it): the cell's 101 + webSocket is bridged to the raw connection, framed by `ws`.
  const { WebSocketServer } = await import("ws");
  const servers = new Map<number, UpgradeServer>();
  const wss = (maxPayload: number) => {
    let server = servers.get(maxPayload);
    if (!server) {
      // Text that is not UTF-8 is taken, as kj-http takes it (a client's own frames, from celld).
      server = new WebSocketServer({ noServer: true, maxPayload, skipUTF8Validation: true });
      servers.set(maxPayload, server);
    }
    return server;
  };
  inner.do.on("upgrade", async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const fail = (status: number, body: string, extra: Record<string, string> = {}) => {
      const lines = [
        `HTTP/1.1 ${status} ${status === 409 ? "Conflict" : "Error"}`,
        `${PEER_HEADERS.version}: ${PROTOCOL}`,
        `content-length: ${Buffer.byteLength(body)}`,
        "connection: close",
      ];
      for (const [k, v] of Object.entries(extra)) lines.push(`${k}: ${v}`);
      socket.end(`${lines.join("\r\n")}\r\n\r\n${body}`);
    };
    const stub = stubFor(
      opts.runtime,
      String(req.headers["x-cells-scope"] ?? ""),
      req.headers["x-cells-do-name"] as string | undefined,
    );
    if (!stub) return fail(400, "malformed cell scope");
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers))
      if (typeof v === "string" && !CONTROL.includes(k)) headers.set(k, v);
    const url = /^https?:\/\//.test(req.url ?? "")
      ? (req.url as string)
      : `http://${req.headers.host ?? "cell"}${req.url ?? "/"}`;
    const protocols = req.headers["sec-websocket-protocol"] as string | undefined;
    await bridgeUpgrade(
      wss,
      req,
      socket,
      head,
      () =>
        stub.fetch(
          incomingRequest(
            withUpgrade(
              new Request(url, { headers }),
              "websocket",
              protocols ? { "Sec-WebSocket-Protocol": protocols } : undefined,
            ),
          ),
        ),
      (e) =>
        notOwner(e)
          ? fail(409, "stale route", { "x-cells-route-error": "stale-owner" })
          : fail(500, String((e as Error)?.message ?? e)),
      async (refusal) => fail(refusal.status, await refusal.text()),
      (e) => fail(400, String((e as Error)?.message ?? e)),
    );
  });

  const server: Server = createServer(async (req, res) => {
    const logRoute = /^\/peer\/log\/(append|seal|tail)$/.exec(req.url ?? "")?.[1];
    if (logRoute && opts.follower) {
      if (req.method !== "POST") return reply(res, 405, {}, "method not allowed");
      // celld: append bodies up to its request limit plus 1 MiB, the rest up to 64 KiB
      const limit = logRoute === "append" ? 129 * 1024 * 1024 : 64 * 1024;
      let body: Uint8Array;
      try {
        body = await readBody(req, limit);
      } catch {
        return reply(res, 413, { "content-type": "text/plain" }, "body too large");
      }
      const denied = verifyPeerRequest(key, opts.node, "POST", req.url!, req.headers, body, seen);
      if (denied)
        return reply(res, denied.status, { "content-type": "text/plain" }, denied.message);
      try {
        const f = opts.follower;
        if (logRoute === "append")
          return reply(
            res,
            200,
            { "content-type": "application/json" },
            JSON.stringify(await f.append(body)),
          );
        const json = JSON.parse(new TextDecoder().decode(body));
        if (logRoute === "seal")
          return reply(
            res,
            200,
            { "content-type": "application/json" },
            JSON.stringify(await f.seal(json)),
          );
        return reply(res, 200, { "content-type": "application/octet-stream" }, await f.tail(json));
      } catch (e) {
        return reply(
          res,
          400,
          { "content-type": "text/plain" },
          String((e as Error)?.message ?? e),
        );
      }
    }
    if (req.url === "/peer/probe" && req.method === "GET" && opts.probe) {
      const denied = verifyPeerRequest(
        key,
        opts.node,
        "GET",
        "/peer/probe",
        req.headers,
        new Uint8Array(),
        seen,
      );
      if (denied)
        return reply(res, denied.status, { "content-type": "text/plain" }, denied.message);
      try {
        const answer = await opts.probe(String(req.headers["x-cells-probe-challenge"] ?? ""));
        return reply(res, 200, { "content-type": "application/json" }, JSON.stringify(answer));
      } catch (e) {
        return reply(
          res,
          400,
          { "content-type": "text/plain" },
          String((e as Error)?.message ?? e),
        );
      }
    }
    reply(res, 404, {}, "not found");
  });
  // Upgraded tunnels leave the HTTP server's bookkeeping (closeAllConnections() does not reach
  // them) but still hold server.close() open: a peer's long-lived tunnel, or a WebSocket bridged
  // through one, would keep a closing node from ever leaving the fleet.
  const tunnels = new Set<Duplex>();
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = req.url ?? "/";
    const refuse = (status: number, message: string, extra: Record<string, string> = {}) => {
      const lines = [
        `HTTP/1.1 ${status} ${message}`,
        `${PEER_HEADERS.version}: ${PROTOCOL}`,
        "connection: close",
        "content-length: 0",
      ];
      for (const [k, v] of Object.entries(extra)) lines.push(`${k}: ${v}`);
      socket.end(`${lines.join("\r\n")}\r\n\r\n`);
    };
    if (path !== "/peer/tunnel" || req.headers.upgrade !== "celld-tunnel")
      return refuse(404, "Not Found");
    const denied = verifyPeerRequest(
      key,
      opts.node,
      req.method ?? "GET",
      path,
      req.headers,
      new Uint8Array(),
      seen,
    );
    if (denied)
      return refuse(
        denied.status,
        denied.message,
        denied.stale ? { "x-cells-route-error": "stale-owner" } : {},
      );
    if (req.headers["x-cells-tunnel-version"] !== "5") return refuse(426, "Upgrade Required");
    const kind = req.headers["x-cells-tunnel-kind"];
    if (kind !== "do" && kind !== "rpc") return refuse(400, "Bad Request");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "upgrade: celld-tunnel",
        "connection: upgrade",
        "x-cells-tunnel-version: 5",
        `${PEER_HEADERS.version}: ${PROTOCOL}`,
      ].join("\r\n") + "\r\n\r\n",
    );
    if (head?.length) socket.unshift(head);
    tunnels.add(socket);
    socket.once("close", () => tunnels.delete(socket));
    inner[kind].emit("connection", socket);
  });
  await new Promise<void>((r) => server.listen(opts.port ?? 0, host, () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    addr: `${host}:${port}`,
    // No new tunnel. A call a peer already sent on a pooled tunnel is still on its way: the open
    // tunnels stay a moment and answer (closing after the answer), as a leaving node's public
    // listener does, instead of cutting the call ("socket hang up", #228). Then idle ones close;
    // calls in flight on the others finish (for at most 5 s), then whatever is left is cut.
    close: async () => {
      leaving = true;
      const stopped = new Promise<void>((r) => NetServer.prototype.close.call(server, () => r()));
      if (tunnels.size > 0) await new Promise((r) => setTimeout(r, LINGER_MS));
      server.close(); // http.Server's own: drops idle connections, stops its connection timer
      for (const s of Object.values(inner)) s.closeIdleConnections?.();
      if (inFlight > 0)
        await new Promise<void>((r) => {
          drained = r;
          setTimeout(r, 5_000).unref?.();
        });
      server.closeAllConnections?.();
      for (const s of Object.values(inner)) s.closeAllConnections?.();
      for (const t of tunnels) t.destroy();
      tunnels.clear();
      await stopped;
    },
  };
}

/**
 * The calling half (celld's node A): open a signed tunnel to the owner node and send one call
 * through it — `fetch` on a `do` tunnel, JS RPC on an `rpc` tunnel (V8-serialized arguments;
 * the reply decoded as celld encodes it, a callee exception rethrown with its properties).
 */
/** A signed `celld-tunnel` upgrade to the owner node: the raw connection after its 101. */
async function openTunnel(
  key: Uint8Array,
  source: string,
  owner: { node: string; addr: string; cellKey?: string },
  kind: "do" | "rpc",
): Promise<import("node:net").Socket> {
  const { request } = await import("node:http");
  const [host, port] = [
    owner.addr.slice(0, owner.addr.lastIndexOf(":")),
    Number(owner.addr.slice(owner.addr.lastIndexOf(":") + 1)),
  ];
  const socket = await new Promise<import("node:net").Socket>((resolve, reject) => {
    const req = request({
      host,
      port,
      path: "/peer/tunnel",
      method: "GET",
      headers: {
        upgrade: "celld-tunnel",
        connection: "upgrade",
        "x-cells-tunnel-version": "5",
        "x-cells-tunnel-kind": kind,
        ...signPeerRequest(key, source, owner.node, "GET", "/peer/tunnel"),
      },
    });
    req.on("upgrade", (_res, sock) => resolve(sock as import("node:net").Socket));
    req.on("response", (res) =>
      reject(
        Object.assign(new Error(`peer tunnel refused: ${res.statusCode}`), {
          stale: res.headers["x-cells-route-error"] === "stale-owner",
        }),
      ),
    );
    // No connection to the owner (its process is gone, its lease still live): celld's answer.
    req.on("error", (e) =>
      reject(new DurableObjectRoutingError(owner.cellKey ?? owner.node, { cause: e })),
    );
    req.end();
  });
  return socket;
}

/**
 * Idle tunnels per (caller, owner, address, kind), reused for the next call as celld does
 * (main/peer_tunnel.rs): h1 keep-alive inside the tunnel, one call at a time on each. An agent
 * whose connections are signed tunnels: the signature covers the upgrade, once per tunnel.
 */
const tunnelAgents = new Map<string, import("node:http").Agent>();
async function tunnelAgent(
  key: Uint8Array,
  source: string,
  owner: { node: string; addr: string },
  kind: "do" | "rpc",
): Promise<import("node:http").Agent> {
  const id = `${source}\n${owner.node}\n${owner.addr}\n${kind}`;
  let agent = tunnelAgents.get(id);
  if (!agent) {
    const { Agent } = await import("node:http");
    class TunnelAgent extends Agent {
      override createConnection(
        _options: import("node:http").ClientRequestArgs,
        done?: (err: Error | null, stream: Duplex) => void,
      ): undefined {
        openTunnel(key, source, owner, kind).then(
          (socket) => done?.(null, socket),
          (e) => done?.(e as Error, undefined as never),
        );
        return undefined;
      }
    }
    agent = new TunnelAgent({ keepAlive: true, maxFreeSockets: 64, keepAliveMsecs: 30_000 });
    tunnelAgents.set(id, agent);
  }
  return agent;
}

async function tunnelCall(
  key: Uint8Array,
  source: string,
  owner: { node: string; addr: string; cellKey?: string },
  kind: "do" | "rpc",
  inner: { method: string; path: string; headers: Record<string, string>; body?: Uint8Array },
): Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }> {
  const { request } = await import("node:http");
  const agent = await tunnelAgent(key, source, { node: owner.node, addr: owner.addr }, kind);
  const [host, port] = [
    owner.addr.slice(0, owner.addr.lastIndexOf(":")),
    Number(owner.addr.slice(owner.addr.lastIndexOf(":") + 1)),
  ];
  const once = () =>
    new Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }>(
      (resolve, reject) => {
        const req = request(
          { agent, host, port, method: inner.method, path: inner.path, headers: inner.headers },
          async (res) => {
            try {
              const chunks: Buffer[] = [];
              for await (const c of res) chunks.push(c as Buffer);
              const headers: Record<string, string> = {};
              for (const [k, v] of Object.entries(res.headers))
                if (typeof v === "string") headers[k] = v;
              resolve({
                status: res.statusCode ?? 500,
                headers,
                body: new Uint8Array(Buffer.concat(chunks)),
              });
            } catch (e) {
              reject(e);
            }
          },
        );
        req.on("error", (e) => reject(Object.assign(e, { reused: req.reusedSocket })));
        req.end(inner.body);
      },
    );
  const owned = (e: unknown) =>
    e instanceof DurableObjectRoutingError && owner.cellKey
      ? new DurableObjectRoutingError(owner.cellKey, { cause: e.cause })
      : e;
  try {
    return await once();
  } catch (e) {
    // A pooled tunnel can close between its last call and this one (the owner's idle timeout):
    // the body is buffered, so the call goes once more on a fresh tunnel, as celld does.
    if (!(e as { reused?: boolean }).reused) throw owned(e);
    try {
      return await once();
    } catch (e2) {
      throw owned(e2);
    }
  }
}

/**
 * Routing to cells celld nodes own, for CellRuntimeOptions.peers: `ownerOf` reads the cell's
 * own.json, `endpoint` reaches the owner's address from its node record through the tunnel.
 */
export function celldPeers(opts: { store: ObjectStore; node: string }) {
  let key: Promise<Uint8Array> | undefined;
  const json = async <T>(k: string) => {
    const o = await opts.store.get(k);
    return o ? (JSON.parse(new TextDecoder().decode(o.body)) as T) : undefined;
  };
  const staleError = (cellKey: string) =>
    Object.assign(new Error(`${cellKey} is owned by another node`), {
      name: "CellOwnedElsewhereError",
    });
  return {
    async ownerOf(cellKey: string) {
      const own = await json<{ node: string }>(`cells/${cellKey.replace("/", ":")}/own.json`);
      return own?.node && own.node !== opts.node ? own.node : undefined;
    },
    /** Reached only when endpoint() found no live node lease for the owner: the cell is about
     * to move (celld takes it once the lease has expired). */
    link(owner: string): never {
      throw new DurableObjectRoutingError(owner, { ownerGone: true });
    },
    async endpoint(owner: string, cellKey: string, name: string | undefined) {
      const lease = await json<{ addr: string; expires_ms: number }>(`nodes/${owner}.json`);
      if (!lease?.addr || lease.expires_ms <= Date.now()) return undefined;
      key ??= loadPeerKey(opts.store);
      const k = await key;
      const target = { node: owner, addr: lease.addr, cellKey };
      const scope = cellKey.replace("/", ":");
      const control = (h: Record<string, string>) => ({
        ...h,
        "x-cells-scope": scope,
        ...(name !== undefined ? { "x-cells-do-name": name } : {}),
      });
      // A WebSocket to a cell celld owns: the client handshake crosses a `do` tunnel and `ws`
      // speaks the frames on it; the caller gets a 101 with a WebSocketPair end bridged to it.
      const tunnelWebSocket = async (req: Request, url: URL) => {
        const socket = await openTunnel(k, opts.node, target, "do");
        const { WebSocket: WsClient } = await import("ws");
        const protocols = req.headers
          .get("sec-websocket-protocol")
          ?.split(",")
          .map((p) => p.trim())
          .filter(Boolean);
        const remote = new WsClient(`ws://${url.host}${url.pathname}${url.search}`, protocols, {
          createConnection: () => socket,
          headers: control({}),
        });
        await new Promise<void>((resolve, reject) => {
          remote.once("open", () => resolve());
          remote.once(
            "unexpected-response",
            (_q: unknown, res: { statusCode?: number; headers: Record<string, unknown> }) =>
              reject(
                res.headers["x-cells-route-error"] === "stale-owner"
                  ? staleError(cellKey)
                  : new Error(`WebSocket through the tunnel refused: ${res.statusCode}`),
              ),
          );
          remote.once("error", reject);
        });
        const pair = new WebSocketPair();
        const [client, server] = [pair[0], pair[1]];
        server.accept();
        server.addEventListener("message", (e) => remote.send((e as MessageEvent).data));
        remote.on("message", (d: Buffer, isBinary: boolean) =>
          server.send(isBinary ? new Uint8Array(d) : d.toString()),
        );
        // Each close passes as it was made, as between a Worker and its object on workerd
        // (statewalker/cellb.dev#599): 1005 without a code, a dropped connection as a disconnect.
        server.addEventListener("close", (e) =>
          closeAs(remote, (e as CloseEvent).code, (e as CloseEvent).reason),
        );
        remote.on("close", (c: number, reason: Buffer) => {
          if (c === 1006) disconnect(server);
          else if (c === 1005) server.close();
          else server.close(c, reason.toString());
        });
        return new CellsResponse(null, {
          status: 101,
          webSocket: client,
          headers: remote.protocol ? { "Sec-WebSocket-Protocol": remote.protocol } : {},
        }) as Response;
      };
      return {
        async fetch(req: Request) {
          const url = new URL(req.url);
          if (req.headers.get("upgrade")?.toLowerCase() === "websocket")
            return tunnelWebSocket(req, url);
          const headers: Record<string, string> = {};
          req.headers.forEach((v, h) => {
            if (!h.startsWith("x-cells-")) headers[h] = v;
          });
          headers.host ??= url.host;
          const body =
            req.method === "GET" || req.method === "HEAD"
              ? undefined
              : new Uint8Array(await req.arrayBuffer());
          const r = await tunnelCall(k, opts.node, target, "do", {
            method: req.method,
            path: url.pathname + url.search,
            headers: control(headers),
            body,
          });
          if (r.status === 409 && r.headers["x-cells-route-error"] === "stale-owner")
            throw staleError(cellKey);
          const out = new Headers();
          for (const [h, v] of Object.entries(r.headers))
            if (!h.startsWith("x-cells-")) out.set(h, v);
          return new Response(r.status === 204 || r.status === 304 ? null : (r.body as BodyInit), {
            status: r.status,
            headers: out,
          });
        },
        async call(method: string, args: unknown[]) {
          const body = serialize(toAnotherNode(args));
          const r = await tunnelCall(k, opts.node, target, "rpc", {
            method: "POST",
            path: "/",
            headers: control({
              "x-cells-rpc-method": method,
              "content-type": "application/octet-stream",
              "content-length": String(body.length),
            }),
            body,
          });
          if (r.status === 409 && r.headers["x-cells-route-error"] === "stale-owner")
            throw staleError(cellKey);
          if (r.status !== 200)
            throw new Error(
              `remote RPC failed with ${r.status}: ${new TextDecoder().decode(r.body)}`,
            );
          if (r.body[0] === 0xff) return deserialize(r.body);
          if (r.body[0] === 0) {
            const [error, props] = deserialize(r.body.subarray(1)) as [
              unknown,
              Record<string, unknown>,
            ];
            if (error instanceof Error) Object.assign(error, props, { remote: true });
            throw error;
          }
          throw new Error("RPC stubs cannot cross from celld to cellb");
        },
      };
    },
  };
}
