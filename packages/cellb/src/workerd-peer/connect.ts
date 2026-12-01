/**
 * workerd's cluster CONNECT (node-cluster.ts has the protocol) over any byte stream, with
 * WebCrypto only: the dialing and the answering halves, so a runtime without sockets (a browser)
 * runs them over a stream that a relay pipes to TCP (node-bridge.ts). The relay sees the bytes but
 * holds no key: the MAC is made and checked here.
 */
import { type Client, RpcConnection } from "./rpc.js";

/** A duplex byte stream: a TCP socket, or a WebSocket a relay pipes to one. */
export interface ByteStream {
  write(bytes: Uint8Array): void;
  /** Bytes as they arrive. */
  onData(cb: (bytes: Uint8Array) => void): void;
  onClose(cb: () => void): void;
  close(): void;
}

const AUTH_HEADER = "cf-cluster-auth";
const AUTH_WINDOW_MS = 30_000;
const enc = new TextEncoder();
const dec = new TextDecoder();
const isNodeId = (s: string) => /^[0-9a-f]{32}$/.test(s);
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

async function mac(key: string, node: string, target: string, ms: string, nonce: string) {
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const text = `workerd cluster connect v2\n${node}\n${target}\n${ms}\n${nonce}`;
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(text)));
}

/** The auth header of a CONNECT to instance `node` dialed at `target`. */
export async function connectAuthHeader(
  key: string,
  node: string,
  target: string,
  now = Date.now(),
) {
  if (!isNodeId(node)) throw new Error(`${node} is not a workerd instance id`);
  const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
  return `${node}.${now}.${nonce}.${hex(await mac(key, node, target, String(now), nonce))}`;
}

/** An RPC session over a stream. */
export function sessionOverStream(stream: ByteStream, bootstrap?: Client): RpcConnection {
  const conn = new RpcConnection({
    bootstrap,
    write: (b) => stream.write(b),
    onClose: () => stream.close(),
  });
  stream.onData((b) => conn.feed(b));
  stream.onClose(() => conn.close());
  return conn;
}

const HEAD_LIMIT = 8192;
const HEAD_TIMEOUT_MS = 10_000;

/**
 * Reads an HTTP head (to the blank line); resolves with it and the bytes after it. A head over
 * 8 KiB, or not complete within 10 s, closes the stream.
 */
function readHead(stream: ByteStream): Promise<{
  head: string;
  rest: Uint8Array;
  feed: (cb: (b: Uint8Array) => void) => void;
}> {
  return new Promise((resolve, reject) => {
    let buf = new Uint8Array(0);
    let done = false;
    let sink: ((b: Uint8Array) => void) | undefined;
    const early: Uint8Array[] = [];
    let failed = false;
    const fail = (why: string) => {
      if (done) return;
      done = true;
      failed = true;
      clearTimeout(timer);
      buf = new Uint8Array(0);
      stream.close();
      reject(new Error(why));
    };
    const timer = setTimeout(() => fail("no complete HTTP head in time"), HEAD_TIMEOUT_MS);
    (timer as { unref?: () => void }).unref?.();
    stream.onData((b) => {
      if (done) {
        if (sink) sink(b);
        else if (!failed) early.push(b); // a failed head drops what follows
        return;
      }
      const next = new Uint8Array(buf.length + b.length);
      next.set(buf);
      next.set(b, buf.length);
      buf = next;
      const text = dec.decode(buf);
      const end = text.indexOf("\r\n\r\n");
      if (end < 0) {
        if (buf.length > HEAD_LIMIT) fail("HTTP head too long");
        return;
      }
      done = true;
      clearTimeout(timer);
      const headBytes = enc.encode(text.slice(0, end + 4)).length;
      const rest = buf.subarray(headBytes);
      buf = new Uint8Array(0);
      resolve({
        head: text.slice(0, end),
        rest,
        feed: (cb) => {
          sink = cb;
          for (const e of early.splice(0)) cb(e);
        },
      });
    });
    stream.onClose(() => fail("closed during CONNECT"));
  });
}

/** A stream whose first bytes were already read: the rest arrive as before. */
function after(
  stream: ByteStream,
  rest: Uint8Array,
  feed: (cb: (b: Uint8Array) => void) => void,
): ByteStream {
  return {
    write: (b) => stream.write(b),
    close: () => stream.close(),
    onClose: (cb) => stream.onClose(cb),
    onData: (cb) => {
      if (rest.length) cb(rest);
      feed(cb);
    },
  };
}

/** The dialing half: CONNECT to instance `node` at `address`, then an RPC session. */
export async function dialOverStream(
  stream: ByteStream,
  o: { address: string; node: string; key: string; bootstrap?: Client },
): Promise<RpcConnection> {
  const head = readHead(stream);
  const auth = await connectAuthHeader(o.key, o.node, o.address);
  stream.write(
    enc.encode(`CONNECT cluster:1 HTTP/1.1\r\nhost: cluster:1\r\n${AUTH_HEADER}: ${auth}\r\n\r\n`),
  );
  let got: Awaited<typeof head>;
  try {
    got = await head;
  } catch (e) {
    stream.close();
    throw e;
  }
  const status = got.head.split("\r\n")[0];
  if (!status.startsWith("HTTP/1.1 200")) {
    stream.close();
    throw new Error(`refused: ${status}`);
  }
  return sessionOverStream(after(stream, got.rest, got.feed), o.bootstrap);
}

/**
 * The answering half: checks the CONNECT a peer sent (workerd's check_connect_auth: this
 * instance, the address it was dialed at, a clock within 30 s, a nonce once), then serves
 * `bootstrap` over an RPC session, or refuses with 403.
 */
export function clusterAcceptor(o: { node: string; key: string; advertise: () => string }) {
  if (!isNodeId(o.node)) throw new Error(`${o.node} is not a workerd instance id (32 hex digits)`);
  const nonces = new Map<string, number>();
  return async (
    stream: ByteStream,
    bootstrap: () => Client,
  ): Promise<RpcConnection | undefined> => {
    const got = await readHead(stream).catch(() => undefined); // (closed by readHead)
    if (!got) return undefined;
    const refuse = () => {
      stream.write(enc.encode("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n"));
      stream.close();
      return undefined;
    };
    const lines = got.head.split("\r\n");
    if (!/^CONNECT \S+ HTTP\/1\.1$/.test(lines[0])) return refuse();
    const auth =
      lines
        .slice(1)
        .find((l) => l.toLowerCase().startsWith(`${AUTH_HEADER}:`))
        ?.slice(AUTH_HEADER.length + 1)
        .trim() ?? "";
    const parts = auth.split(".");
    const [node, ms, nonce, tag] = parts;
    const now = Date.now();
    for (const [n, at] of nonces) if (now - at > 2 * AUTH_WINDOW_MS) nonces.delete(n);
    if (
      parts.length !== 4 ||
      node !== o.node ||
      !/^[0-9a-f]+$/.test(nonce ?? "") ||
      !/^[0-9a-f]{64}$/.test(tag ?? "") ||
      nonces.has(nonce) ||
      !/^\d+$/.test(ms) ||
      Math.abs(now - Number(ms)) > AUTH_WINDOW_MS
    )
      return refuse();
    // Taken before the (asynchronous) MAC check, so a replay arriving meanwhile is refused;
    // given back if the MAC is wrong.
    nonces.set(nonce, now);
    const want = hex(await mac(o.key, node, o.advertise(), ms, nonce));
    let diff = want.length ^ tag.length;
    for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ tag.charCodeAt(i);
    if (diff) {
      nonces.delete(nonce);
      return refuse();
    }
    stream.write(enc.encode("HTTP/1.1 200 OK\r\n\r\n"));
    return sessionOverStream(after(stream, got.rest, got.feed), bootstrap());
  };
}
