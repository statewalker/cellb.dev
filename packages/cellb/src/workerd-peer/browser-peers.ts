/**
 * A runtime without sockets (a browser) as a node of a workerd cluster, through a relay
 * (node-bridge.ts) that pipes WebSockets to TCP: it reaches peers' objects by dialing through
 * it, and serves its own on a port the relay opens for it. The CONNECT's MAC is made and checked
 * here (connect.ts); the relay holds no key.
 */
import type { CellRuntime } from "../core/runtime.js";
import { type ByteStream, clusterAcceptor, dialOverStream } from "./connect.js";
import { type DialPeer, type WorkerdCluster, workerdDebugPort, workerdPeers } from "./peers.js";

/** A WebSocket as a byte stream, once open. */
function wsStream(url: string): Promise<ByteStream> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    const data: ((b: Uint8Array) => void)[] = [];
    const closed: (() => void)[] = [];
    const queued: Uint8Array[] = [];
    let isClosed = false;
    ws.onmessage = (e) => {
      const b = new Uint8Array(e.data as ArrayBuffer);
      if (data.length) for (const cb of data) cb(b);
      else queued.push(b);
    };
    ws.onclose = () => {
      isClosed = true;
      for (const cb of closed) cb();
    };
    ws.onerror = () => reject(new Error(`relay ${url}: unreachable`));
    ws.onopen = () =>
      resolve({
        write: (b) => ws.readyState === WebSocket.OPEN && ws.send(b as Uint8Array<ArrayBuffer>),
        onData: (cb) => {
          data.push(cb);
          for (const b of queued.splice(0)) cb(b);
        },
        onClose: (cb) => (isClosed ? cb() : closed.push(cb)),
        close: () => ws.close(),
      });
  });
}

const wsBase = (bridge: string) => {
  const u = new URL(bridge, (globalThis as { location?: Location }).location?.href);
  u.protocol = u.protocol === "https:" ? "wss:" : u.protocol === "http:" ? "ws:" : u.protocol;
  return u.href.replace(/\/$/, "");
};

/** Dials peers through the relay at `bridge` (its base URL, e.g. `/cluster`). */
export function bridgeDial(bridge: string): DialPeer {
  const base = wsBase(bridge);
  return async (o) =>
    dialOverStream(await wsStream(`${base}/dial?target=${encodeURIComponent(o.address)}`), o);
}

export interface BrowserClusterNode {
  /** The runtime's `peers`: reaches objects other nodes own. */
  peers: ReturnType<typeof workerdPeers>;
  /** Serves this runtime's objects on a port the relay opens, and advertises it. */
  serve(runtime: CellRuntime): Promise<{ address: string; close(): void }>;
}

/** This browser as a node of the workerd cluster whose bucket is `bucket`. */
export function browserClusterNode(
  bucket: WorkerdCluster,
  o: { key: string; scriptName?: string; bridge: string },
): BrowserClusterNode {
  const base = wsBase(o.bridge);
  return {
    peers: workerdPeers(bucket, {
      key: o.key,
      scriptName: o.scriptName,
      dial: bridgeDial(o.bridge),
    }),
    async serve(runtime) {
      const bootstrap = workerdDebugPort(runtime, { scriptName: o.scriptName });
      const control = new WebSocket(`${base}/listen`);
      let address = "";
      const accept = clusterAcceptor({ node: bucket.node, key: o.key, advertise: () => address });
      const sessions = new Set<{ close(): void }>();
      await new Promise<void>((resolve, reject) => {
        control.onerror = () => reject(new Error(`relay ${base}: unreachable`));
        control.onmessage = (e) => {
          const m = JSON.parse(String(e.data)) as { address?: string; incoming?: string };
          if (m.address) {
            address = m.address;
            resolve();
          } else if (m.incoming)
            void wsStream(`${base}/accept?id=${m.incoming}`)
              .then((s) =>
                accept(s, bootstrap).then(
                  (conn) => {
                    if (!conn) return; // refused: the acceptor closed it
                    sessions.add(conn);
                    conn.onClosed(() => sessions.delete(conn));
                  },
                  () => s.close(),
                ),
              )
              .catch(() => {});
        };
      });
      await bucket.advertise(address);
      return {
        address,
        close() {
          control.close();
          for (const s of [...sessions]) s.close();
        },
      };
    },
  };
}
