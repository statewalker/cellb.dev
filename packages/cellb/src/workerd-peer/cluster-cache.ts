/**
 * The Cache API of a node in a workerd cluster: one cache across the cluster's nodes, CellB's
 * and workerd's, as workerd 1.20261217.1 runs its `<script>-cache` service in a cluster
 * (server/services/cache-cluster.rs; bindings/cache-cluster.ts). Each key is held by the node
 * rendezvous hashing ranks first among the live nodes; the others keep near copies, leased.
 * Messages go to the cache service of the peer, over the session to it (workerd's
 * `peer_service`), and come in through this node's cluster port (`resolve_peer_cache`).
 * Nothing is kept across a restart.
 */

import { ClusteredCacheStore, clusterCacheTiming } from "../bindings/cache-cluster.js";
import type { ClusterMembership } from "../bindings/cache-cluster-logic.js";
import { CacheDirectory, type CacheService } from "../bindings/cache-directory.js";
import type { PeerService } from "./peers.js";

/** What the cache needs of the node's bucket (workerd-cells.ts). */
export interface ClusterCacheBucket {
  node: string;
  membership(): ClusterMembership;
  listedAddress(node: string): string | undefined;
}

/** What the cache needs of the node's peers (peers.ts' `workerdPeers`). */
export interface ClusterCachePeers {
  serviceFetch(node: string, address: string, service: string, request: Request): Promise<Response>;
}

/** A node's part of its cluster's cache. */
export interface ClusterCache {
  /** The cache's service, `<script>-cache`: the Cache API's backend (`sharedServices.cache`). */
  service: CacheService;
  /** The services peers reach: this one (`startWorkerdClusterPort`'s `services`). */
  services(name: string): PeerService | undefined;
  /**
   * Stops serving the keys this node holds, then waits until the leases it granted on them ran
   * out (workerd's `leave_wait_ms`): call before the node leaves the cluster.
   */
  leave(): Promise<void>;
  /** Stops the protocol: what still waits on it is an outcome that is unknown. */
  close(): void;
}

/**
 * The cache of node `bucket.node` in a cluster whose leases last `leaseTtlMs` (workerd's 20 s by
 * default: every node of the cluster must use the same), its records held in memory.
 */
export function clusterCache(
  bucket: ClusterCacheBucket,
  peers: ClusterCachePeers,
  o: { scriptName: string; leaseTtlMs?: number; now?: () => number },
): ClusterCache {
  const name = `${o.scriptName}-cache`;
  const store = new ClusteredCacheStore({
    node: bucket.node,
    name,
    membership: () => bucket.membership(),
    send: async (to, request) => {
      // As workerd's `peer_service`: refused at once for a node the listing does not have live.
      const address = bucket.listedAddress(to);
      if (!address) throw new Error(`cluster node ${to} is not live`);
      return peers.serviceFetch(to, address, name, request);
    },
    timing: clusterCacheTiming(o.leaseTtlMs),
  });
  const serve: PeerService = async (from, request) => {
    // A request no peer sent on is the cache's own protocol, which CellB does not serve peers.
    if (from === undefined) throw new Error(`CellB serves cache "${name}" to cluster peers only`);
    return store.message(from, request);
  };
  let leaving: Promise<void> | undefined;
  return {
    service: new CacheDirectory(undefined, { store, now: o.now }),
    services: (service) => (service === name ? serve : undefined),
    leave: () =>
      (leaving ??= (async () => {
        store.drain();
        await new Promise((r) => setTimeout(r, store.leaveWaitMs));
      })()),
    close: () => store.close(),
  };
}
