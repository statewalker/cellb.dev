// A Wasmer sandbox's network, fenced by outbound intercepts: the bridge behind the patched SDK's
// `network: { mode: "bridge" }` (patches/@wasmer__sdk@0.19.1.patch, "cellb-w1"). The guest's DNS
// lookups and TCP connects all land here, on the thread of the Wasmer client:
//
//   - a name an intercept covers resolves to a fake address (198.18.0.0/15, RFC 2544's benchmark
//     range), remembered as that name; a connect to it, or to an intercepted IP, is answered here
//     by an HTTP/1.1 server (http1.ts) that hands each request to the intercept's fetcher;
//   - anything else goes to the upstream (the host's network, Node only) when the container was
//     started with enableInternet and its engine has egress "host"; otherwise DNS fails
//     (ENOTFOUND) and connects are refused. Without an upstream there is no path out but the
//     intercepts.
//
// Listening and loopback stay inside the sandbox (the SDK's virtual network), as in "http" mode.
// WinterTC APIs only.

import { type ByteDuplex, ByteReader, serveHttp1 } from "./http1.ts";
import { type Destination, type InterceptTable, isHostname, parseIp } from "./rules.ts";
import type { InterceptCa } from "./tls/ca.ts";
import { acceptTls } from "./tls/server.ts";

type Wake = (id: number, event: string) => boolean | undefined;

/** The SDK's bridge contract (NetworkBridge in the patched @wasmer/sdk types). */
export interface WasmerNetworkBridge {
  readonly id: number;
  setWakeCallback(callback: Wake): void;
  setUpstream?(upstream: WasmerNetworkBridge): void;
  resolve(host: string): Promise<string[]>;
  connectTcp(local: string, peer: string): Promise<{ id: number; local: string; peer: string }>;
  socketRead(id: number, maximum: number): Uint8Array | null | undefined;
  socketWrite(id: number, bytes: Uint8Array): number;
  socketFlush(id: number): boolean;
  socketClose(id: number): void;
  socketReadable(id: number): number;
  socketWritable(id: number): number;
  socketSetNoDelay(id: number, enabled: boolean): void;
  socketSetKeepAlive(id: number, enabled: boolean): void;
  socketRefresh(id: number): void;
  close?(): void;
}

// Ids of these bridges sit above the SDK's own (which count from 1).
let nextBridgeId = 0x40000000;
const FAKE_BASE = (198 << 24) | (18 << 16); // 198.18.0.0/15
const FAKE_SIZE = 1 << 17;
/** Unread bytes buffered for the guest before the intercept's writes wait. */
const HIGH_WATER = 1024 * 1024;
/**
 * The guest's bytes the intercept's server has not read yet: above this the socket is not
 * writable (backpressure), so a guest cannot grow the host's memory through it.
 */
const INBOX_MAX = 1024 * 1024;

const notFound = (host: string) =>
  Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}: this container has no egress`), {
    code: "ENOTFOUND",
  });
const refused = (peer: string) =>
  Object.assign(new Error(`connect ECONNREFUSED ${peer}: this container has no egress`), {
    code: "ECONNREFUSED",
  });

function parseAddress(value: string): { host: string; port: number } {
  const b = /^\[([^\]]+)\]:(\d+)$/.exec(value);
  if (b) return { host: b[1], port: Number(b[2]) };
  const i = value.lastIndexOf(":");
  return { host: value.slice(0, i), port: Number(value.slice(i + 1)) };
}
const ipText = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");

/** A socket whose far end is in this realm: what an intercepted connection is. */
interface LocalSocket {
  kind: "local";
  chunks: Uint8Array[];
  buffered: number;
  ended: boolean;
  /** the guest's bytes the server has not read yet (at most INBOX_MAX) */
  inbox: Uint8Array[];
  inboxBytes: number;
  /** wakes the server's pending read */
  arrived?: () => void;
  closedByGuest: boolean;
  drained: (() => void)[];
}
interface UpstreamSocket {
  kind: "upstream";
  uid: number;
}

export interface InterceptBridgeOptions {
  intercepts: InterceptTable;
  /** What answers an intercepted connection (HTTP; HTTPS sniffs and terminates TLS first). */
  serve?: (conn: ByteDuplex, dest: Destination & { host: string }) => Promise<void>;
  /** The CA that signs HTTPS intercepts' certificates; without it, TLS is refused. */
  ca?: () => Promise<InterceptCa>;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

/** The network bridge of one Wasmer sandbox with outbound intercepts. */
export class InterceptBridge implements WasmerNetworkBridge {
  readonly id = nextBridgeId++;
  #intercepts: InterceptTable;
  #serve: NonNullable<InterceptBridgeOptions["serve"]>;
  #log: NonNullable<InterceptBridgeOptions["log"]>;
  #upstream?: WasmerNetworkBridge;
  #wake: Wake = () => true;
  #sockets = new Map<number, LocalSocket | UpstreamSocket>();
  #byUpstream = new Map<number, number>();
  #nextSocket = 1;
  #fakeByName = new Map<string, string>();
  #nameByFake = new Map<string, string>();
  #nextFake = 1;
  #closed = false;

  constructor(opts: InterceptBridgeOptions) {
    this.#intercepts = opts.intercepts;
    this.#log = opts.log ?? (() => {});
    this.#serve =
      opts.serve ?? ((conn, dest) => serveIntercepted(conn, dest, this.#intercepts, opts.ca));
  }

  /** The host's network for traffic no intercept takes: given only when egress is allowed. */
  setUpstream(upstream: WasmerNetworkBridge): void {
    this.#upstream = upstream;
    upstream.setWakeCallback((uid, event) => {
      const id = this.#byUpstream.get(uid);
      return id === undefined ? true : this.#emit(id, event);
    });
  }

  setWakeCallback(callback: Wake): void {
    this.#wake = callback;
  }

  #emit(id: number, event: string): boolean {
    if (this.#closed) return true;
    const ok = this.#wake(id, event);
    if (ok === false) setTimeout(() => this.#emit(id, event), 0);
    return true;
  }

  async resolve(host: string): Promise<string[]> {
    const name = host.toLowerCase().replace(/\.$/, "");
    if (name === "localhost") return ["127.0.0.1"];
    const literal = name.replace(/^\[|\]$/g, "");
    if (parseIp(literal)) return [literal];
    // a name that is no hostname ("good.com/", "x@good.com") resolves nowhere: it could neither
    // match a rule honestly nor name a URL's host
    if (isHostname(name)) {
      if (this.#intercepts.names(name)) return [this.#fakeFor(name)];
      if (this.#upstream) return this.#upstream.resolve(host);
    }
    this.#log("outbound_refused", { host: name, reason: "dns" });
    throw notFound(name);
  }

  #fakeFor(name: string): string {
    let ip = this.#fakeByName.get(name);
    if (!ip) {
      if (this.#nextFake >= FAKE_SIZE) throw new Error("too many intercepted names");
      ip = ipText(FAKE_BASE + this.#nextFake++);
      this.#fakeByName.set(name, ip);
      this.#nameByFake.set(ip, name);
    }
    return ip;
  }

  async connectTcp(local: string, peer: string) {
    if (this.#closed) throw new Error("the container's network is closed");
    const { host: ip, port } = parseAddress(peer);
    const name = this.#nameByFake.get(ip);
    const dest: Destination = { host: name, ip: name ? undefined : ip, port };
    const intercepted =
      this.#intercepts.match("http", dest) ?? this.#intercepts.match("https", dest);
    if (!intercepted) {
      // an address no intercept covers, or an intercepted name on a port no rule covers
      if (this.#upstream) {
        // with egress, what no intercept takes goes out: an intercepted name on another port
        // to its real address
        let target = peer;
        if (name) {
          const [real] = await this.#upstream.resolve(name);
          if (!real) throw refused(peer);
          target = real.includes(":") ? `[${real}]:${port}` : `${real}:${port}`;
        }
        const d = await this.#upstream.connectTcp(local, target);
        const id = this.#nextSocket++;
        this.#sockets.set(id, { kind: "upstream", uid: d.id });
        this.#byUpstream.set(d.id, id);
        return { id, local: d.local, peer: d.peer };
      }
      this.#log("outbound_refused", { host: name ?? ip, port, reason: "connect" });
      throw refused(peer);
    }
    const id = this.#nextSocket++;
    const s: LocalSocket = {
      kind: "local",
      chunks: [],
      buffered: 0,
      ended: false,
      inbox: [],
      inboxBytes: 0,
      closedByGuest: false,
      drained: [],
    };
    // the guest's bytes, read by the server at its own pace: the guest's writes wait for it
    const fromGuest = new ReadableStream<Uint8Array>(
      {
        pull: async (ctl) => {
          while (!s.inbox.length && !s.closedByGuest)
            await new Promise<void>((r) => {
              s.arrived = r;
            });
          const chunk = s.inbox.shift();
          if (!chunk) return ctl.close();
          const wasFull = s.inboxBytes >= INBOX_MAX;
          s.inboxBytes -= chunk.length;
          if (wasFull && s.inboxBytes < INBOX_MAX) this.#emit(id, "writable");
          ctl.enqueue(chunk);
        },
      },
      { highWaterMark: 0 },
    );
    this.#sockets.set(id, s);
    const toGuest = new WritableStream<Uint8Array>({
      write: async (chunk) => {
        if (s.closedByGuest) throw new Error("the guest closed the connection");
        s.chunks.push(chunk.slice());
        s.buffered += chunk.length;
        this.#emit(id, "readable");
        if (s.buffered > HIGH_WATER) await new Promise<void>((r) => s.drained.push(r));
      },
      close: () => {
        s.ended = true;
        this.#emit(id, "close");
      },
      abort: () => {
        s.ended = true;
        this.#emit(id, "close");
      },
    });
    const host = name ?? ip;
    this.#log("outbound_intercepted", { host, port });
    void this.#serve({ readable: fromGuest, writable: toGuest }, { host, ip, port })
      .catch(() => {})
      .finally(() => {
        s.ended = true;
        this.#emit(id, "close");
      });
    queueMicrotask(() => this.#emit(id, "writable"));
    return { id, local: "10.0.2.15:49152", peer: `${ip}:${port}` };
  }

  /** The upstream: only upstream sockets call it, and they exist only with one. */
  #up(): WasmerNetworkBridge {
    if (!this.#upstream) throw new Error("this container has no egress");
    return this.#upstream;
  }

  #socket(id: number) {
    return this.#sockets.get(id);
  }

  socketRead(id: number, maximum: number): Uint8Array | null | undefined {
    const s = this.#socket(id);
    if (!s) return null;
    if (s.kind === "upstream") return this.#up().socketRead(s.uid, maximum);
    if (s.buffered === 0) return s.ended ? null : undefined;
    const out = new Uint8Array(Math.min(maximum, s.buffered));
    let at = 0;
    while (at < out.length) {
      const c = s.chunks[0];
      const n = Math.min(out.length - at, c.length);
      out.set(c.subarray(0, n), at);
      at += n;
      if (n === c.length) s.chunks.shift();
      else s.chunks[0] = c.subarray(n);
    }
    s.buffered -= out.length;
    if (s.buffered <= HIGH_WATER) for (const r of s.drained.splice(0)) r();
    return out;
  }

  socketWrite(id: number, bytes: Uint8Array): number {
    const s = this.#socket(id);
    if (!s) throw new Error("socket is closed");
    if (s.kind === "upstream") return this.#up().socketWrite(s.uid, bytes);
    if (s.closedByGuest) throw new Error("socket is closed");
    // accept what fits: a full inbox takes nothing until the server reads (socketWritable says so)
    const n = Math.min(bytes.byteLength, Math.max(0, INBOX_MAX - s.inboxBytes));
    if (n === 0) return 0;
    s.inbox.push(bytes.slice(0, n));
    s.inboxBytes += n;
    s.arrived?.();
    s.arrived = undefined;
    return n;
  }

  socketFlush(id: number): boolean {
    const s = this.#socket(id);
    if (!s) return false;
    return s.kind === "upstream" ? this.#up().socketFlush(s.uid) : !s.closedByGuest;
  }

  socketClose(id: number): void {
    const s = this.#socket(id);
    if (!s) return;
    this.#sockets.delete(id);
    if (s.kind === "upstream") {
      this.#byUpstream.delete(s.uid);
      this.#up().socketClose(s.uid);
      return;
    }
    s.closedByGuest = true;
    s.arrived?.();
    s.arrived = undefined;
    for (const r of s.drained.splice(0)) r();
  }

  socketReadable(id: number): number {
    const s = this.#socket(id);
    if (!s) return 0;
    if (s.kind === "upstream") return this.#up().socketReadable(s.uid);
    return s.buffered || (s.ended ? 0 : -1);
  }

  socketWritable(id: number): number {
    const s = this.#socket(id);
    if (!s) return 0;
    if (s.kind === "upstream") return this.#up().socketWritable(s.uid);
    if (s.closedByGuest) return 0;
    const room = INBOX_MAX - s.inboxBytes;
    return room > 0 ? Math.min(room, 64 * 1024) : -1; // -1: would block
  }

  socketSetNoDelay(id: number, enabled: boolean): void {
    const s = this.#socket(id);
    if (s?.kind === "upstream") this.#up().socketSetNoDelay(s.uid, enabled);
  }

  socketSetKeepAlive(id: number, enabled: boolean): void {
    const s = this.#socket(id);
    if (s?.kind === "upstream") this.#up().socketSetKeepAlive(s.uid, enabled);
  }

  socketRefresh(id: number): void {
    const s = this.#socket(id);
    if (!s) return;
    if (s.kind === "upstream") {
      this.#up().socketRefresh(s.uid);
      return;
    }
    queueMicrotask(() => {
      if (!this.#sockets.has(id)) return;
      if (s.buffered > 0) this.#emit(id, "readable");
      if (s.ended) this.#emit(id, "close");
      else this.#emit(id, "writable");
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const id of [...this.#sockets.keys()]) this.socketClose(id);
    this.#upstream?.close?.();
    this.#wake = () => true;
  }
}

/**
 * An intercepted connection: HTTP to the matching `http` rule's fetcher, or, when it opens with a
 * TLS ClientHello, TLS terminated with a certificate the CA issues for the dialled host, then
 * HTTPS to the matching `https` rule's fetcher. Either kind with no rule for it is closed.
 */
export async function serveIntercepted(
  conn: ByteDuplex,
  dest: Destination & { host: string },
  intercepts: InterceptTable,
  ca?: () => Promise<InterceptCa>,
): Promise<void> {
  const reader = new ByteReader(conn.readable);
  const first = await reader.peek();
  if (first === undefined) return;
  const kind = first === 0x16 ? "https" : "http";
  const rule = intercepts.match(kind, dest);
  if (!rule || (kind === "https" && !ca)) {
    reader.cancel();
    await conn.writable.abort(new Error(`no ${kind.toUpperCase()} intercept`)).catch(() => {});
    return;
  }
  let target: ByteDuplex = conn;
  let http1Reader: ByteReader | undefined = reader;
  if (kind === "https" && ca) {
    // the certificate names the host the guest dialled (the name it resolved, or the IP), as
    // the URLs do: a client that asked for another name (SNI) rejects it
    const authority = await ca();
    const tls = await acceptTls(conn, reader, () => authority.leaf(dest.host));
    target = tls.plain;
    http1Reader = undefined;
  }
  // the rule is read per request: a re-registered address takes the next one
  await serveHttp1(target, (req) => (intercepts.match(kind, dest) ?? rule).fetcher.fetch(req), {
    scheme: kind,
    host: dest.host,
    port: dest.port,
    reader: http1Reader,
  });
}
