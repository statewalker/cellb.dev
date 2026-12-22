/**
 * The cluster's Cache API store: which node holds an entry, and when a write is done; a port of
 * workerd 1.20261217.1's `cluster/logic/cache.rs`, with no I/O. No bucket operations beyond the
 * leases nodes already hold. bindings/cache-cluster.ts drives it.
 *
 * A key's home is the node rendezvous hashing ranks first in a node's view (`successor`,
 * bucket/workerd-handoff.ts). A node holds a key's entry, which matches and writes go to, only
 * while it is active (`ClusterCacheTiming`) and the key's home in its own view, and drops it once
 * its view moves the key away. So at most one node holds a key's entry at a time: an active node
 * registered longer ago than any fresh view may be stale, so two active nodes list each other, and
 * rendezvous ranks one above the other in both views.
 *
 * Other nodes serve a key only from near copies, each within its lease. A hit leases the value
 * for `leaseMs` from when the asker sent the request, by its own clock. The asker serves a near
 * copy that long, then renews it with a request that names the version it holds, which the home
 * answers without the value if unchanged. The home acks a write only once the leases it granted
 * on the key have run out, so no copy of the old value outlives the write. For the same reason a
 * match issued while a fetch of its key is in flight, within the lease that fetch's answer
 * brings, shares the answer. Leases need no handover: a node that stops serving a key does so long
 * before another starts, as a joining node waits `joinMs`, a fenced node stops before its record
 * expires, and a leaving node expires its record only `leaseWaitMs` after it stopped.
 *
 * A delete whose target is not active goes on down the ranking. An active node that answers the
 * key is not its own proves no node holds it. A put to a home that is not active is not stored.
 *
 * The executor sets `fresh` and `active` by the timing, treats a node missing from a fresh view
 * as fenced, and keeps nothing across a restart, after which the node registers again.
 *
 * Safety (test/p564-cache-cluster-logic.test.ts checks it by workerd's simulation): once a
 * delete, or a put that stored, is done, no match issued later returns a value whose put stored
 * before that write began. A miss is always allowed.
 */
import { compareRank, successor } from "../bucket/workerd-handoff.js";

/** How fresh a view must be, how long writes wait, how long leases last (ms). */
export interface ClusterCacheTiming {
  /**
   * A view whose listing began longer ago than this is stale: the node serves nothing and starts
   * no writes.
   */
  readonly staleMs: number;
  /** A node is active only this long after its registration returned. */
  readonly joinMs: number;
  /** A match or write not done by then fails. */
  readonly timeoutMs: number;
  /** How long a near copy is served. */
  readonly leaseMs: number;
}

/** workerd's `Timing::DEFAULT`. */
export const CLUSTER_CACHE_TIMING: ClusterCacheTiming = Object.freeze({
  staleMs: 15_000,
  joinMs: 25_000,
  timeoutMs: 30_000,
  leaseMs: 1_000,
});

/**
 * The default timing with every time divided by `divisor`, for tests, as workerd's
 * `unsafeTimeDivisor` divides it; undefined if `divisor` is 0 or rounds the lease down to 0.
 */
export function dividedClusterCacheTiming(divisor: number): ClusterCacheTiming | undefined {
  if (!Number.isInteger(divisor) || divisor <= 0) return undefined;
  const t = CLUSTER_CACHE_TIMING;
  const divided = {
    staleMs: Math.floor(t.staleMs / divisor),
    joinMs: Math.floor(t.joinMs / divisor),
    timeoutMs: Math.floor(t.timeoutMs / divisor),
    leaseMs: Math.floor(t.leaseMs / divisor),
  };
  return divided.leaseMs > 0 ? Object.freeze(divided) : undefined;
}

/** Whether a view whose listing began at `listed` is fresh at `now`. */
export function viewFresh(t: ClusterCacheTiming, now: number, listed: number | undefined): boolean {
  return listed !== undefined && Math.max(0, now - listed) < t.staleMs;
}

/** Whether a node registered at `registered` may serve. */
export function nodeActive(
  t: ClusterCacheTiming,
  now: number,
  listed: number | undefined,
  registered: number | undefined,
): boolean {
  return (
    viewFresh(t, now, listed) &&
    registered !== undefined &&
    Math.max(0, now - registered) >= t.joinMs
  );
}

/** How long a home waits out a lease it granted, with clocks 1% apart. */
export function leaseWaitMs(t: ClusterCacheTiming): number {
  return t.leaseMs + Math.floor(t.leaseMs / 25) + 1;
}

/** What a node knows of the cluster's membership (workerd's `Membership`), in wall ms. */
export interface ClusterMembership {
  /** When the latest listing that succeeded started, and the live nodes it found, sorted. */
  listing?: readonly [number, readonly string[]];
  /** When this node's registration answered. */
  registered?: number;
  /** When peers, by clocks up to the allowed skew ahead, may judge this node's lease expired. */
  leaseUntil: number;
  /** Whether this node drains. */
  draining: boolean;
}

/**
 * The view, `fresh` and `active` at wall time `now` (workerd's `Timing::view`): the nodes of the
 * latest listing, fresh from when it started; the lease, from when its renewal was sent; the
 * join, from when the registration answered. A copy's lease stops before peers may judge this
 * node's lease expired. A node that drains is not active, and one that left not fresh.
 */
export function membershipView(
  t: ClusterCacheTiming,
  now: number,
  m: ClusterMembership,
): [string[], boolean, boolean] {
  const listed = m.listing?.[0];
  const fresh = now + leaseWaitMs(t) < m.leaseUntil && viewFresh(t, now, listed);
  const active = fresh && nodeActive(t, now, listed, m.registered) && !m.draining;
  return [[...(m.listing?.[1] ?? [])], fresh, active];
}

/** A value's version: the home that stored it, and a count there. */
export type CacheVersion = readonly [string, number];

const sameVersion = (a: CacheVersion | undefined, b: CacheVersion | undefined) =>
  a !== undefined && b !== undefined && a[0] === b[0] && a[1] === b[1];

/** A hit: the value and its version, or the version the asker has, leased again. */
export type CacheHit<V> = { kind: "value"; value: V; version: CacheVersion } | { kind: "same" };

/** A write's reply: done (whether the key held a value), not this node's key, or inactive. */
export type CacheReply =
  | { kind: "applied"; had: boolean }
  | { kind: "not-home" }
  | { kind: "inactive" };

/** The protocol's messages. */
export type CacheMsg<V> =
  /** A match; `have`, the version of an expired near copy. */
  | { kind: "get"; op: number; key: string; have?: CacheVersion }
  | { kind: "got"; op: number; hit?: CacheHit<V> }
  | { kind: "put"; op: number; key: string; value: V }
  | { kind: "delete"; op: number; key: string }
  | { kind: "wrote"; op: number; reply: CacheReply };

/** A message to node `to`. */
export interface CacheSend<V> {
  to: string;
  msg: CacheMsg<V>;
}

/**
 * What an operation came to: a match's value (undefined: a miss), whether a put stored, whether a
 * delete found a value; undefined for a write that failed or whose outcome is unknown.
 */
export type CacheDone<V> =
  | { kind: "match"; value: V | undefined }
  | { kind: "put"; stored: boolean | undefined }
  | { kind: "delete"; had: boolean | undefined };

interface Near<V> {
  value: V;
  version: CacheVersion;
  until: number;
}

type Op =
  | {
      kind: "fetch";
      key: string;
      sent: number;
      have: CacheVersion | undefined;
      /** Matches the answer also answers. */
      joined: number[];
    }
  | { kind: "put"; home: string }
  | { kind: "delete"; key: string; ranking: string[]; at: number };

/** The id of a message's operation. */
export function opOf<V>(msg: CacheMsg<V>): number {
  return msg.op;
}

/** One node's part of the cluster's cache (workerd's `Cache<V>`). */
export class ClusterCache<V> {
  readonly me: string;
  readonly timing: ClusterCacheTiming;
  #now = 0;
  #view: string[] = [];
  #fresh = false;
  #active = false;
  #next = 0;
  readonly #home = new Map<string, [V, CacheVersion]>();
  /** Until when copies this node gave out of each key may be served; kept while inactive. */
  readonly leases = new Map<string, number>();
  /**
   * Copies of entries homed elsewhere: served until `until`, then kept ten leases more to
   * revalidate by version.
   */
  readonly near = new Map<string, Near<V>>();
  /** The operations under way, by id (iterated in id order, as workerd's BTreeMap). */
  readonly ops = new Map<number, [number, Op]>();
  /** Acks of writes, held until the key's leases run out. */
  #held: [number, CacheSend<V>][] = [];
  #sends: CacheSend<V>[] = [];
  #done: [number, CacheDone<V>][] = [];

  constructor(me: string, timing: ClusterCacheTiming) {
    this.me = me;
    this.timing = timing;
  }

  /** The operations' ids, in order. */
  #opIds(): number[] {
    return [...this.ops.keys()].sort((a, b) => a - b);
  }

  /** The node `key` lives at, by this node's view. */
  homeOf(key: string): string | undefined {
    return successor(key, this.#view);
  }

  /**
   * The latest view, and what this node may do with it. Entries whose key the view moves away
   * are dropped, and every one while inactive.
   */
  set(now: number, view: string[], fresh: boolean, active: boolean): void {
    this.#now = now;
    this.#fresh = fresh;
    this.#active = active;
    if (!active) this.#home.clear();
    if (view.length === this.#view.length && view.every((n, i) => n === this.#view[i])) return;
    this.#view = view;
    for (const key of [...this.#home.keys()])
      if (successor(key, view) !== this.me) this.#home.delete(key);
    // A node that left the view fenced: writes stop waiting for it.
    const gone = this.#opIds().filter((id) => {
      const op = (this.ops.get(id) as [number, Op])[1];
      if (op.kind === "put") return !view.includes(op.home);
      if (op.kind === "delete") return !view.includes(op.ranking[op.at] as string);
      return false;
    });
    for (const id of gone) this.#advance(id);
  }

  /** Sends the acks whose leases ran out, drops stale near copies, and fails what has waited past the timeout. */
  tick(now: number): void {
    this.#now = now;
    const ready = this.#held.filter(([at]) => at <= now);
    this.#held = this.#held.filter(([at]) => at > now);
    for (const [, send] of ready) this.#sends.push(send);
    for (const [key, until] of [...this.leases]) if (!(until > now)) this.leases.delete(key);
    const keep = 10 * this.timing.leaseMs;
    for (const [key, near] of [...this.near]) if (!(near.until + keep > now)) this.near.delete(key);
    const timeout = this.timing.timeoutMs;
    const late = this.#opIds().filter(
      (id) => Math.max(0, now - (this.ops.get(id) as [number, Op])[0]) > timeout,
    );
    for (const id of late) {
      const entry = this.ops.get(id);
      if (!entry) continue;
      this.ops.delete(id);
      const op = entry[1];
      if (op.kind === "fetch") {
        this.#fetched(id, op.joined, undefined);
        continue;
      }
      this.#done.push([
        id,
        op.kind === "put" ? { kind: "put", stored: undefined } : { kind: "delete", had: undefined },
      ]);
    }
  }

  /**
   * The transport knows that `op`'s message or its answer will not arrive, say a refused
   * connection. A match misses now; its late answer is ignored, as after a timeout. A put's
   * outcome is unknown now: waiting would end the same way. A delete waits on, to go on down the
   * ranking once its target leaves the view; going on now could reach an active node that
   * answers `not-home` while the target still serves the key.
   */
  lost(op: number): void {
    const entry = this.ops.get(op);
    if (!entry) return;
    const o = entry[1];
    if (o.kind === "fetch") {
      this.ops.delete(op);
      this.#fetched(op, o.joined, undefined);
    } else if (o.kind === "put") {
      this.ops.delete(op);
      this.#done.push([op, { kind: "put", stored: undefined }]);
    }
  }

  /** The entry of `key` this node holds as its home. */
  held(key: string): V | undefined {
    return this.#home.get(key)?.[0];
  }

  /** Drops an entry or near copy, to make room. */
  evict(key: string): void {
    this.#home.delete(key);
    this.near.delete(key);
  }

  takeSends(): CacheSend<V>[] {
    const sends = this.#sends;
    this.#sends = [];
    return sends;
  }

  takeDone(): [number, CacheDone<V>][] {
    const done = this.#done;
    this.#done = [];
    return done;
  }

  /** A match; its result comes as a `match` done under the returned id. */
  get(key: string): number {
    const id = this.#id();
    const now = this.#now;
    const near = this.near.get(key);
    if (near && now < near.until) {
      this.#done.push([id, { kind: "match", value: near.value }]);
      return id;
    }
    if (this.#serves(key)) {
      this.#done.push([id, { kind: "match", value: this.#home.get(key)?.[0] }]);
      return id;
    }
    const lease = this.timing.leaseMs;
    for (const other of this.#opIds()) {
      const op = (this.ops.get(other) as [number, Op])[1];
      if (op.kind === "fetch" && op.key === key && now < op.sent + lease) {
        op.joined.push(id);
        return id;
      }
    }
    const home = this.homeOf(key);
    if (home !== undefined && this.#fresh && home !== this.me) {
      const have = this.near.get(key)?.version;
      this.#sends.push({ to: home, msg: { kind: "get", op: id, key, have } });
      this.ops.set(id, [now, { kind: "fetch", key, sent: now, have, joined: [] }]);
    } else this.#done.push([id, { kind: "match", value: undefined }]);
    return id;
  }

  put(key: string, value: V): number {
    const id = this.#id();
    this.near.delete(key);
    const home = this.homeOf(key);
    if (home === undefined || !this.#fresh) {
      this.#done.push([id, { kind: "put", stored: undefined }]);
      return id;
    }
    this.#sends.push({ to: home, msg: { kind: "put", op: id, key, value } });
    this.ops.set(id, [this.#now, { kind: "put", home }]);
    return id;
  }

  delete(key: string): number {
    const id = this.#id();
    this.near.delete(key);
    if (!this.#fresh || this.#view.length === 0) {
      this.#done.push([id, { kind: "delete", had: undefined }]);
      return id;
    }
    const ranking = [...this.#view].sort((a, b) => compareRank(key, b, a));
    this.#sends.push({ to: ranking[0] as string, msg: { kind: "delete", op: id, key } });
    this.ops.set(id, [this.#now, { kind: "delete", key, ranking, at: 0 }]);
    return id;
  }

  receive(from: string, msg: CacheMsg<V>): void {
    switch (msg.kind) {
      case "get": {
        const entry = this.#serves(msg.key) ? this.#home.get(msg.key) : undefined;
        const hit: CacheHit<V> | undefined = entry
          ? sameVersion(msg.have, entry[1])
            ? { kind: "same" }
            : { kind: "value", value: entry[0], version: entry[1] }
          : undefined;
        if (hit) {
          const until = this.#now + leaseWaitMs(this.timing);
          this.leases.set(msg.key, Math.max(this.leases.get(msg.key) ?? 0, until));
        }
        this.#sends.push({ to: from, msg: { kind: "got", op: msg.op, hit } });
        return;
      }
      case "got": {
        const entry = this.ops.get(msg.op);
        if (!entry || entry[1].kind !== "fetch") return;
        this.ops.delete(msg.op);
        const { key, sent, have, joined } = entry[1];
        const until = sent + this.timing.leaseMs;
        let value: V | undefined;
        if (msg.hit?.kind === "value") {
          this.near.set(key, { value: msg.hit.value, version: msg.hit.version, until });
          value = msg.hit.value;
        } else if (msg.hit?.kind === "same") {
          const near = this.near.get(key);
          if (near && sameVersion(have, near.version)) {
            near.until = Math.max(near.until, until);
            value = near.value;
          }
        } else this.near.delete(key);
        this.#fetched(msg.op, joined, value);
        return;
      }
      case "put":
        this.#reply(from, msg.op, msg.key, this.#apply(msg.key, { value: msg.value }));
        return;
      case "delete":
        this.#reply(from, msg.op, msg.key, this.#apply(msg.key, undefined));
        return;
      case "wrote": {
        const op = this.ops.get(msg.op)?.[1];
        let done: CacheDone<V>;
        if (op?.kind === "put" && op.home === from)
          done = { kind: "put", stored: msg.reply.kind === "applied" };
        else if (op?.kind === "delete" && op.ranking[op.at] === from) {
          if (msg.reply.kind === "applied") done = { kind: "delete", had: msg.reply.had };
          else if (msg.reply.kind === "not-home") done = { kind: "delete", had: false };
          else {
            this.#advance(msg.op);
            return;
          }
        } else return;
        this.ops.delete(msg.op);
        this.#done.push([msg.op, done]);
        return;
      }
    }
  }

  /** Ends fetch `id`, and the matches that joined it, with `value`. */
  #fetched(id: number, joined: number[], value: V | undefined): void {
    for (const one of [id, ...joined]) this.#done.push([one, { kind: "match", value }]);
  }

  #id(): number {
    this.#next += 1;
    return this.#next;
  }

  /** Whether this node is the key's home (an inactive node holds nothing). */
  #serves(key: string): boolean {
    return this.homeOf(key) === this.me;
  }

  #apply(key: string, put: { value: V } | undefined): CacheReply {
    if (!this.#active) return { kind: "inactive" };
    if (!this.#serves(key)) return { kind: "not-home" };
    let had: boolean;
    if (put) {
      const version: CacheVersion = [this.me, this.#id()];
      had = this.#home.has(key);
      this.#home.set(key, [put.value, version]);
    } else had = this.#home.delete(key);
    return { kind: "applied", had };
  }

  /**
   * Answers a write once the leases this node granted on the key have run out: whatever it
   * answers, it may have served the old value.
   */
  #reply(from: string, op: number, key: string, reply: CacheReply): void {
    const send: CacheSend<V> = { to: from, msg: { kind: "wrote", op, reply } };
    const at = this.leases.get(key);
    if (at !== undefined && at > this.#now) this.#held.push([at, send]);
    else this.#sends.push(send);
  }

  /** A write's target is not active or left the view: a put's outcome is unknown, and a delete goes on down the ranking. */
  #advance(id: number): void {
    const entry = this.ops.get(id);
    if (!entry) return;
    const [since, op] = entry;
    if (op.kind === "fetch") return;
    this.ops.delete(id);
    if (op.kind === "put") {
      this.#done.push([id, { kind: "put", stored: undefined }]);
      return;
    }
    let at = -1;
    for (let i = op.at + 1; i < op.ranking.length; i++)
      if (this.#view.includes(op.ranking[i] as string)) {
        at = i;
        break;
      }
    if (at < 0) {
      // No node in the ranking is active: nobody serves the key.
      this.#done.push([id, { kind: "delete", had: false }]);
      return;
    }
    this.#sends.push({
      to: op.ranking[at] as string,
      msg: { kind: "delete", op: id, key: op.key },
    });
    this.ops.set(id, [since, { kind: "delete", key: op.key, ranking: op.ranking, at }]);
  }
}
