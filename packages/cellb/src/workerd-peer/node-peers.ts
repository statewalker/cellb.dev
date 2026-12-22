/**
 * workerd cluster peers on Node: sessions over TCP (node-cluster.ts), and the cluster port that
 * serves this node's objects. The protocol itself is in peers.ts, free of sockets.
 */
import type { CellRuntime } from "../core/runtime.js";
import { type ClusterPort, dialPeer, startClusterPort } from "./node-cluster.js";
import {
  type PeerService,
  workerdPeers as peersWith,
  type WorkerdCluster,
  workerdDebugPort,
} from "./peers.js";

/** The runtime's `peers` in a cluster with workerd instances, over TCP. */
export function workerdPeers(bucket: WorkerdCluster, o: { key: string; scriptName?: string }) {
  return peersWith(bucket, { ...o, dial: dialPeer });
}

/**
 * Serves this runtime's objects to workerd peers on a cluster port, and publishes its address in
 * this node's record so peers find it.
 */
export async function startWorkerdClusterPort(
  runtime: CellRuntime,
  bucket: WorkerdCluster,
  o: {
    key: string;
    host?: string;
    port?: number;
    advertise?: string;
    scriptName?: string;
    /** The services peers reach by name: this node's clustered cache. */
    services?: (name: string) => PeerService | undefined;
  },
): Promise<ClusterPort> {
  const port = await startClusterPort({
    node: bucket.node,
    key: o.key,
    host: o.host,
    port: o.port,
    advertise: o.advertise,
    bootstrap: workerdDebugPort(runtime, { scriptName: o.scriptName, services: o.services }),
  });
  await bucket.advertise(o.advertise ?? port.address);
  return port;
}
