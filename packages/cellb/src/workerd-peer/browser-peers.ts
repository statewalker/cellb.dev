/**
 * A runtime without sockets (a browser, a worker) as a node of a workerd cluster, through a relay
 * (relay.ts) over any webrun-wire message pipe: it reaches peers' objects by dialing through it,
 * and serves its own on a port the relay opens for it. The CONNECT's MAC is made and checked here
 * (connect.ts); the relay holds no key.
 */
import type { MessageTarget } from "@statewalker/webrun-rpc";
import { messageTargetOverWebSocket, openWebSocket } from "@statewalker/webrun-streams-ws";
import type { CellRuntime } from "../core/runtime.js";
import { clusterAcceptor, dialOverStream } from "./connect.js";
import {
  type DialPeer,
  type PeerService,
  type WorkerdCluster,
  workerdDebugPort,
  workerdPeers,
} from "./peers.js";
import { type ClusterTransport, relayTransport } from "./relay.js";

const wsUrl = (bridge: string) => {
  const u = new URL(bridge, (globalThis as { location?: Location }).location?.href);
  u.protocol = u.protocol === "https:" ? "wss:" : u.protocol === "http:" ? "ws:" : u.protocol;
  return u.href;
};

/** The relay at `url` (`attachClusterBridge`'s path, e.g. `/cluster`), over one WebSocket. */
export async function webSocketRelay(url: string): Promise<ClusterTransport> {
  const ws = await openWebSocket({ url: wsUrl(url) });
  return relayTransport(messageTargetOverWebSocket(ws).target as unknown as MessageTarget);
}

/** A transport that is opened on first use, and again after it closed, until `close()`. */
function reopening(open: () => Promise<ClusterTransport>) {
  let current: Promise<ClusterTransport> | undefined;
  let stopped = false;
  const get = () => {
    if (stopped) return Promise.reject(new Error("this cluster node is closed"));
    if (!current) {
      const p = open();
      current = p;
      p.then(
        (t) =>
          t.closed.then(() => {
            if (current === p) current = undefined;
          }),
        () => {
          if (current === p) current = undefined;
        },
      );
    }
    return current;
  };
  return {
    get,
    async close() {
      stopped = true;
      const t = await current?.catch(() => undefined);
      current = undefined;
      await t?.close();
    },
  };
}

/** Dials peers through a relay. */
export function relayDial(transport: () => Promise<ClusterTransport>): DialPeer {
  return async (o) => dialOverStream(await (await transport()).dial(o.address), o);
}

export interface BrowserClusterNode {
  /** The runtime's `peers`: reaches objects other nodes own. */
  peers: ReturnType<typeof workerdPeers>;
  /**
   * Serves this runtime's objects on a port the relay opens, and advertises it; again on a new
   * port if the relay's pipe drops, until closed. `services`: those peers reach by name (the
   * node's clustered cache).
   */
  serve(
    runtime: CellRuntime,
    o?: { services?: (name: string) => PeerService | undefined },
  ): Promise<{ readonly address: string; close(): void }>;
  /** Ends the sessions to peers and closes the relay's pipe. */
  close(): Promise<void>;
}

/**
 * This node in the workerd cluster whose bucket is `bucket`, through a relay: `relay` opens the
 * transport (`webSocketRelay(url)`, or `relayTransport(pipe)` over a MessagePort or any other
 * webrun-wire pipe), or `bridge` names a WebSocket relay by URL.
 */
export function browserClusterNode(
  bucket: WorkerdCluster,
  o: {
    key: string;
    scriptName?: string;
    relay?: () => Promise<ClusterTransport>;
    bridge?: string;
  },
): BrowserClusterNode {
  const bridge = o.bridge;
  const open = o.relay ?? (bridge ? () => webSocketRelay(bridge) : undefined);
  if (!open) throw new Error("browserClusterNode: give `relay` or `bridge`");
  const relay = reopening(open);
  const transport = relay.get;
  let serving: { close(): void } | undefined;
  const peers = workerdPeers(bucket, {
    key: o.key,
    scriptName: o.scriptName,
    dial: relayDial(transport),
  });
  return {
    async close() {
      serving?.close();
      peers.close();
      await relay.close();
    },
    peers,
    async serve(runtime, served = {}) {
      const bootstrap = workerdDebugPort(runtime, {
        scriptName: o.scriptName,
        services: served.services,
      });
      let address = "";
      const accept = clusterAcceptor({ node: bucket.node, key: o.key, advertise: () => address });
      const sessions = new Set<{ close(): void }>();
      let stopped = false;
      let listening: { close(): void } | undefined;
      const listen = async () => {
        const t = await transport();
        const l = await t.listen((s) => {
          accept(s, bootstrap).then(
            (conn) => {
              if (!conn) return; // refused: the acceptor closed it
              sessions.add(conn);
              conn.onClosed(() => sessions.delete(conn));
            },
            () => s.close(),
          );
        });
        if (stopped) {
          l.close(); // closed meanwhile: neither keep the port nor advertise it
          return;
        }
        listening = l;
        address = l.address;
        await bucket.advertise(address);
        // The pipe dropped: listen again on a new one, while serving.
        void t.closed.then(async () => {
          for (let delay = 500; !stopped; delay = Math.min(delay * 2, 10_000)) {
            await new Promise((r) => setTimeout(r, delay));
            if (stopped) return;
            try {
              await listen();
              return;
            } catch {
              // the relay is still away
            }
          }
        });
      };
      await listen();
      const handle = {
        get address() {
          return address;
        },
        close() {
          stopped = true;
          listening?.close();
          for (const s of [...sessions]) s.close();
        },
      };
      serving = handle;
      return handle;
    },
  };
}
