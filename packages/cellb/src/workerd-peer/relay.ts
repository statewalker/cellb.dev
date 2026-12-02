/**
 * A workerd cluster node without sockets (a browser, a worker) reaches the cluster's TCP ports
 * through a relay, over any message pipe webrun-wire adapts: a WebSocket
 * (`@statewalker/webrun-streams-ws`), a MessagePort to a page, worker or ServiceWorker that holds
 * one, a Chrome extension port, a PeerJS or LiveKit channel…
 *
 * One webrun-rpc port multiplexer runs over the pipe; each cluster session is one port, carried
 * as a webrun `Duplex` (bytes in, bytes out):
 *
 *   port {kind: "dial", target}   this node → the relay: a TCP connection to `target`, piped
 *   port {kind: "listen"}         this node → the relay: a TCP port opened for this node; its
 *                                 first chunk is the address to advertise, and it stays open as
 *                                 long as the port does
 *   port {kind: "session"}        the relay → this node: a peer connected to that port
 *   port {kind: "hold"}           this node → the relay, for the pipe's life: either end sees it
 *                                 end when the other is gone (with the mux's keepalive pings, a
 *                                 dead MessagePort too, which reports nothing itself)
 *
 * The relay only pipes bytes: the CONNECT's MAC is made and checked by this node (connect.ts),
 * so the relay never holds the cluster key. The Node relay is node-relay.ts.
 */
import { msgpackCodec } from "@statewalker/webrun-msgpack";
import {
  duplexOverPort,
  type MessageTarget,
  overPipe,
  type PortCodec,
  type PortMux,
  serveDuplexOverPort,
  structuredCodec,
} from "@statewalker/webrun-rpc";
import type { Duplex } from "@statewalker/webrun-streams";
import type { ByteStream } from "./connect.js";

/** What a cluster node needs of its transport: sessions out, and sessions in. */
export interface ClusterTransport {
  /** A byte stream to `target` (`host:port`), once connected. */
  dial(target: string): Promise<ByteStream>;
  /** Accepts sessions on an address peers can dial; `onSession` gets each. */
  listen(onSession: (s: ByteStream) => void): Promise<{ address: string; close(): void }>;
  /** Resolves once the transport is gone (the pipe closed). */
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

/**
 * How the multiplexer's envelopes (open, message, close, credit, ping: a port id, the port's
 * `meta` and the session's bytes as an opaque payload) go on the pipe. The sessions' own bytes
 * are Cap'n Proto already and pass through untouched; only the envelopes need a codec.
 * - `"msgpack"` (default): encoded to bytes (the payload as a binary field, not re-encoded); works
 *   on every pipe, a WebSocket included.
 * - `"structured"`: cloned as they are, nothing serialized; for a pipe that structured-clones
 *   (a MessagePort), and only when BOTH ends ask for it: two ends that disagree read nothing.
 */
export type RelayCodec = "msgpack" | "structured";
export function relayCodec(codec: RelayCodec = "msgpack"): PortCodec {
  return codec === "structured" ? structuredCodec : msgpackCodec;
}

function queue<T>() {
  const items: T[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  return {
    push(x: T) {
      if (ended) return;
      items.push(x);
      wake?.();
    },
    end() {
      ended = true;
      wake?.();
    },
    async *iterate(): AsyncGenerator<T> {
      for (;;) {
        while (items.length) yield items.shift() as T;
        if (ended) return;
        await new Promise<void>((r) => {
          wake = r;
        });
        wake = undefined;
      }
    },
  };
}

/** Fans bytes to `onData` listeners (those registered late get what came before). */
function receiver() {
  const listeners: ((b: Uint8Array) => void)[] = [];
  const early: Uint8Array[] = [];
  const closes: (() => void)[] = [];
  let closed = false;
  return {
    deliver(b: Uint8Array) {
      if (listeners.length) for (const cb of listeners) cb(b);
      else early.push(b);
    },
    end() {
      if (closed) return false;
      closed = true;
      for (const cb of closes.splice(0)) cb();
      return true;
    },
    onData(cb: (b: Uint8Array) => void) {
      listeners.push(cb);
      for (const b of early.splice(0)) cb(b);
    },
    onClose(cb: () => void) {
      if (closed) cb();
      else closes.push(cb);
    },
    get closed() {
      return closed;
    },
  };
}

/** The caller's end of a `Duplex` as a byte stream: writes feed its input, its output arrives. */
export function duplexByteStream(call: Duplex): ByteStream {
  const input = queue<Uint8Array>();
  const output = call(input.iterate());
  const r = receiver();
  const finish = () => {
    input.end();
    r.end();
  };
  void (async () => {
    try {
      for await (const b of output) r.deliver(b);
    } catch {
      // ended by the peer or the transport
    } finally {
      finish();
    }
  })();
  return {
    write: (b) => {
      if (!r.closed) input.push(b.slice());
    },
    onData: (cb) => r.onData(cb),
    onClose: (cb) => r.onClose(cb),
    close: () => {
      finish();
      void output.return(undefined).catch(() => {});
    },
  };
}

/** The serving end: a `Duplex` that hands each call to `onStream` as a byte stream. */
export function byteStreamDuplex(onStream: (s: ByteStream) => void): Duplex {
  return (input) => {
    const out = queue<Uint8Array>();
    const r = receiver();
    const finish = () => {
      out.end();
      r.end();
    };
    void (async () => {
      try {
        for await (const b of input) r.deliver(b);
      } catch {
        // the caller went away
      } finally {
        finish();
      }
    })();
    onStream({
      write: (b) => {
        if (!r.closed) out.push(b.slice());
      },
      onData: (cb) => r.onData(cb),
      onClose: (cb) => r.onClose(cb),
      close: finish,
    });
    return (async function* () {
      try {
        yield* out.iterate();
      } finally {
        finish();
      }
    })();
  };
}

/** Joins two byte streams: what one receives the other sends; either closing closes both. */
export function joinStreams(a: ByteStream, b: ByteStream): void {
  a.onData((x) => b.write(x));
  b.onData((x) => a.write(x));
  a.onClose(() => b.close());
  b.onClose(() => a.close());
}

/** A pipe's own end, where it reports one (a MessagePort's `close`, a closeSignal). */
export function onPipeEnd(pipe: MessageTarget, end: () => void): void {
  const signal = (pipe as { closeSignal?: AbortSignal }).closeSignal;
  if (signal?.aborted) {
    end();
    return;
  }
  signal?.addEventListener("abort", end, { once: true });
  // Only a real MessagePort: other pipes' addEventListener may take any type as "message".
  if (typeof MessagePort !== "undefined" && pipe instanceof MessagePort)
    pipe.addEventListener("close", end, { once: true });
}

/** Ping period of the relay's multiplexer: three missed pings and the pipe counts as dead. */
export const RELAY_KEEPALIVE_MS = 5_000;

/**
 * This node's end of a relay over `pipe` (a webrun-rpc `MessageTarget`: a MessagePort, or a
 * webrun-streams-ws WebSocket target).
 */
export async function relayTransport(
  pipe: MessageTarget,
  o: {
    keepaliveMs?: number;
    /** The envelopes' codec; the relay's end must use the same (`relayCodec`). */
    codec?: RelayCodec;
  } = {},
): Promise<ClusterTransport> {
  let onSession: ((s: ByteStream) => void) | undefined;
  let mux!: PortMux;
  let closedResolve!: () => void;
  const closed = new Promise<void>((r) => {
    closedResolve = r;
  });
  const options = () => ({ maxMessageSize: mux.maxMessageSize });
  mux = await overPipe(pipe, {
    codec: relayCodec(o.codec),
    side: "initiator",
    keepalive: { intervalMs: o.keepaliveMs ?? RELAY_KEEPALIVE_MS },
  })((port, meta) => {
    if ((meta as { kind?: string } | undefined)?.kind !== "session" || !onSession) return false;
    serveDuplexOverPort(port, byteStreamDuplex(onSession), options());
    return true;
  });
  const end = () => {
    closedResolve();
    void mux.close().catch(() => {});
  };
  onPipeEnd(pipe, end);
  // Held for the pipe's life: it ends when the mux does, whatever closed it.
  const hold = duplexByteStream(duplexOverPort(await mux.openPort({ kind: "hold" }), options()));
  hold.onClose(end);
  return {
    closed,
    async dial(target) {
      const port = await mux.openPort({ kind: "dial", target });
      return duplexByteStream(duplexOverPort(port, options()));
    },
    async listen(handler) {
      if (onSession) throw new Error("this relay already listens for this node");
      onSession = handler;
      try {
        const port = await mux.openPort({ kind: "listen" });
        const control = duplexByteStream(duplexOverPort(port, options()));
        const address = await new Promise<string>((resolve, reject) => {
          control.onData((b) => resolve(new TextDecoder().decode(b)));
          control.onClose(() => reject(new Error("the relay opened no port")));
        });
        control.onClose(() => {
          if (onSession === handler) onSession = undefined;
        });
        return {
          address,
          close: () => {
            if (onSession === handler) onSession = undefined;
            control.close();
          },
        };
      } catch (e) {
        // Refused or failed: this transport may listen again.
        if (onSession === handler) onSession = undefined;
        throw e;
      }
    },
    async close() {
      hold.close();
      end();
    },
  };
}
