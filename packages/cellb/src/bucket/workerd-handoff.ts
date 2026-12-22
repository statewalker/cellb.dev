/**
 * Rendezvous hashing as workerd's cluster ranks its nodes for a name (cluster/logic/handoff.rs in
 * workerd 1.20261217.1): the node a name goes to is the one of the highest `weight` for it, ties
 * to the greater node name, so every node with the same view picks the same one, and names spread
 * evenly over the nodes. The cluster's Cache API homes each key so (bindings/cache-cluster-logic.ts).
 */

const MASK = (1n << 64n) - 1n;
const encoder = new TextEncoder();

/**
 * FNV-1a (64 bits) over the UTF-8 of `object`, a 0xff byte and the UTF-8 of `peer`, then the
 * finalizer of SplitMix64, which FNV's weak mixing of the last bytes needs: workerd's `weight`.
 */
export function weight(object: string, peer: string): bigint {
  let hash = 0xcbf29ce484222325n;
  const mix = (byte: number) => {
    hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & MASK;
  };
  for (const byte of encoder.encode(object)) mix(byte);
  mix(0xff);
  for (const byte of encoder.encode(peer)) mix(byte);
  hash = ((hash ^ (hash >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
  hash = ((hash ^ (hash >> 27n)) * 0x94d049bb133111ebn) & MASK;
  return hash ^ (hash >> 31n);
}

/** Byte order of the UTF-8 of `a` and `b`, as Rust orders `str`s. */
export function compareUtf8(a: string, b: string): number {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number);
  return x.length - y.length;
}

/**
 * Compares `a` and `b` by their weight for `object`, then by name: how workerd ranks the peers of
 * an object (`(weight(object, peer), peer)`).
 */
export function compareRank(object: string, a: string, b: string): number {
  const wa = weight(object, a);
  const wb = weight(object, b);
  return wa === wb ? compareUtf8(a, b) : wa < wb ? -1 : 1;
}

/**
 * The peer of `peers` an object goes to: the highest by `compareRank` (workerd's `successor`,
 * `max_by_key`, which keeps the last of equal maxima). `undefined` for no peers.
 */
export function successor(object: string, peers: Iterable<string>): string | undefined {
  let best: string | undefined;
  for (const peer of peers)
    if (best === undefined || compareRank(object, peer, best) >= 0) best = peer;
  return best;
}
