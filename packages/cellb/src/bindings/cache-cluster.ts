/**
 * The cache's store in a cluster (cache-directory.ts' `CacheStore`): one cache across the nodes,
 * by the protocol in cache-cluster-logic.ts, which this drives; a port of workerd 1.20261217.1's
 * server/services/cache-cluster.rs. A value is a record, held whole in memory once the protocol
 * sees it (workerd spools it to a file in `<path>/cluster-<node>/`), dropped once the protocol
 * drops it. Nothing survives a restart.
 *
 * The protocol runs on a monotonic clock in ms. Its view, `fresh` and `active` come from the
 * membership by wall time (`membershipView`), set before every call and every 20 ms. A draining
 * node is not active but stays in views until it leaves: the keys it is home to, about 1/N, miss
 * meanwhile, and their puts are not stored.
 *
 * A message is HTTP to this service on node `to` (`send`: workerd's `ClusterNode::peer_service`,
 * over its cluster port), whose metadata names its sender as `forwardedBy`, which only a peer
 * sets:
 *
 * - `get`: `GET http://cache/<key>`, with `cf-cache-have: <node> <count>` for the version of a
 *   near copy, answered `cf-cache-reply: value <node> <count>` with the record as the body,
 *   `same` or `miss`.
 * - `put`: `PUT`, the record as the body; `delete`: `POST`. Answered `cf-cache-reply: applied
 *   true`, `applied false`, `not-home` or `inactive`.
 *
 * Each request carries `cf-cache-op: <op>`. Its answer waits for the protocol's reply, which it
 * may hold for leases. A request that fails, or is answered otherwise, is lost (`lost`). A value
 * is received whole before the protocol sees it. Messages to this node itself go straight to the
 * protocol.
 */
import {
  type CacheDone,
  type CacheMsg,
  type CacheVersion,
  CLUSTER_CACHE_TIMING,
  ClusterCache,
  type ClusterCacheTiming,
  type ClusterMembership,
  dividedClusterCacheTiming,
  leaseWaitMs,
  membershipView,
} from "./cache-cluster-logic.js";
import { type CacheFile, type CacheStore, recordFresh } from "./cache-directory.js";

const REPLY = "cf-cache-reply";
/** How often the protocol gets the latest view and its ticks. */
const TICK_MS = 20;
/** How long a match waits for its home's answer to begin. */
const MATCH_ANSWER_MS = 2_000;

/** A record, whole: its bytes as they came. */
class Value implements CacheFile {
  readonly size: number;
  readonly #chunks: Uint8Array[];
  constructor(chunks: Uint8Array[]) {
    this.#chunks = chunks;
    this.size = chunks.reduce((n, c) => n + c.length, 0);
  }
  async *read(start: number, length: number): AsyncIterable<Uint8Array> {
    let at = 0;
    const end = start + length;
    for (const chunk of this.#chunks) {
      const from = Math.max(start, at);
      const to = Math.min(end, at + chunk.length);
      if (from < to) yield chunk.subarray(from - at, to - at);
      at += chunk.length;
      if (at >= end) return;
    }
  }
  /** The record's first `n` bytes. */
  first(n: number): Uint8Array {
    const out = new Uint8Array(Math.min(n, this.size));
    let at = 0;
    for (const chunk of this.#chunks) {
      if (at >= out.length) break;
      const part = chunk.subarray(0, out.length - at);
      out.set(part, at);
      at += part.length;
    }
    return out;
  }
}

/** `chunks`, whole, copied (a transport may reuse its buffers). */
async function spool(
  chunks: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array> | null,
): Promise<Value> {
  const out: Uint8Array[] = [];
  if (chunks)
    for await (const chunk of chunks as AsyncIterable<Uint8Array>)
      if (chunk.length) out.push(chunk.slice());
  return new Value(out);
}

const expired = (value: Value) => !recordFresh(value.first(24), BigInt(Date.now()));

/**
 * Gives the protocol `msg` from `from`, first dropping the entry a match or delete asks for if it
 * expired: a home neither serves nor counts one.
 */
function deliver(cache: ClusterCache<Value>, from: string, msg: CacheMsg<Value>): void {
  if (msg.kind === "get" || msg.kind === "delete") {
    const held = cache.held(msg.key);
    if (held && expired(held)) cache.evict(msg.key);
  }
  cache.receive(from, msg);
}

/** `p`, failed if `ms` passes first. */
function within<T>(ms: number, p: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(new Error(`no answer in ${ms} ms: ${what}`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const U64 = /^\+?[0-9]+$/;
const count = (s: string | undefined): number | undefined =>
  s !== undefined && U64.test(s) ? Number(s) : undefined;

/** workerd's lease, which `unsafeTimeDivisor` divides as it divides the cache's times. */
const WORKERD_LEASE_MS = 20_000;

/**
 * The protocol's times in a cluster whose nodes' leases last `leaseTtlMs`: workerd's divided as
 * its `unsafeTimeDivisor` divides its 20 s lease (every node of a cluster must use the same).
 */
export function clusterCacheTiming(leaseTtlMs = WORKERD_LEASE_MS): ClusterCacheTiming {
  const divisor = WORKERD_LEASE_MS / leaseTtlMs;
  const by = (ms: number) => Math.floor(ms / divisor);
  const t = Number.isInteger(divisor)
    ? dividedClusterCacheTiming(divisor)
    : {
        staleMs: by(CLUSTER_CACHE_TIMING.staleMs),
        joinMs: by(CLUSTER_CACHE_TIMING.joinMs),
        timeoutMs: by(CLUSTER_CACHE_TIMING.timeoutMs),
        leaseMs: by(CLUSTER_CACHE_TIMING.leaseMs),
      };
  if (!t || !(t.leaseMs > 0))
    throw new Error(`cluster: a lease of ${leaseTtlMs} ms rounds a cache time down to 0 ms`);
  return t;
}

/** What a clustered store needs: who it is, the cluster's membership, and a way to its peers. */
export interface ClusteredCacheOptions {
  /** This node, as the cluster lists it. */
  node: string;
  /** The cache service's name, which every node serves (workerd's `<script>-cache`). */
  name: string;
  /** What this node knows of the cluster's membership now (workerd's `Cluster::membership`). */
  membership(): ClusterMembership;
  /**
   * Sends `request`, a message to this service on node `to`, as one this node forwards (with
   * `forwardedBy`); the answer's head comes as it arrives. Fails at once for a node that is not
   * live or cannot be reached.
   */
  send(to: string, request: Request): Promise<Response>;
  /** The protocol's times, by default workerd's. */
  timing?: ClusterCacheTiming;
  /** The wall clock the membership's times are by (ms), `Date.now` by default. */
  now?: () => number;
}

/** The store of a cluster's cache service on one node (workerd's `Clustered`). */
export class ClusteredCacheStore implements CacheStore {
  readonly name: string;
  readonly #me: string;
  readonly #timing: ClusterCacheTiming;
  readonly #cache: ClusterCache<Value>;
  readonly #membership: () => ClusterMembership;
  readonly #send: (to: string, request: Request) => Promise<Response>;
  readonly #wall: () => number;
  readonly #start = performance.now();
  /** This node's operations, awaiting what they came to. */
  readonly #ops = new Map<number, (done: CacheDone<Value> | undefined) => void>();
  /** Peers' messages, awaiting their replies, by sender and op. */
  readonly #asked = new Map<string, (reply: CacheMsg<Value> | undefined) => void>();
  #draining = false;
  #closed = false;
  readonly #tick: ReturnType<typeof setInterval>;

  constructor(o: ClusteredCacheOptions) {
    this.name = o.name;
    this.#me = o.node;
    this.#timing = o.timing ?? CLUSTER_CACHE_TIMING;
    this.#cache = new ClusterCache(o.node, this.#timing);
    this.#membership = o.membership;
    this.#send = o.send;
    this.#wall = o.now ?? Date.now;
    this.#tick = setInterval(() => this.#step((cache) => cache.tick(this.#now())), TICK_MS);
    (this.#tick as { unref?: () => void }).unref?.();
  }

  /** How long after it stops serving a node must stay in the cluster: its copies' leases. */
  get leaveWaitMs(): number {
    return leaseWaitMs(this.#timing);
  }

  #now(): number {
    return Math.floor(performance.now() - this.#start);
  }

  /**
   * Runs `f` on the protocol, given the latest view first, then sends what it sends and delivers
   * what it did.
   */
  #step(f: (cache: ClusterCache<Value>) => void): void {
    const cache = this.#cache;
    const asks: [string, CacheMsg<Value>][] = [];
    const replies: [string, CacheMsg<Value>][] = [];
    const membership = this.#membership();
    const [view, fresh, active] = membershipView(this.#timing, this.#wall(), {
      ...membership,
      draining: membership.draining || this.#draining,
    });
    cache.set(this.#now(), view, fresh, active && !this.#closed);
    f(cache);
    for (;;) {
      const sends = cache.takeSends();
      if (sends.length === 0) break;
      for (const send of sends) {
        if (send.to === this.#me) deliver(cache, this.#me, send.msg);
        else if (send.msg.kind === "got" || send.msg.kind === "wrote")
          replies.push([send.to, send.msg]);
        else asks.push([send.to, send.msg]);
      }
    }
    for (const [op, done] of cache.takeDone()) {
      const waiter = this.#ops.get(op);
      this.#ops.delete(op);
      waiter?.(done);
    }
    for (const [to, msg] of replies) {
      const k = `${to}\n${msg.op}`;
      const waiter = this.#asked.get(k);
      this.#asked.delete(k);
      waiter?.(msg);
    }
    for (const [to, msg] of asks) void this.#ask(to, msg);
  }

  /** Starts the operation `f` returns the id of, and awaits what it comes to. */
  #run(f: (cache: ClusterCache<Value>) => number): Promise<CacheDone<Value> | undefined> {
    if (this.#closed) return Promise.resolve(undefined);
    return new Promise((resolve) => this.#step((cache) => this.#ops.set(f(cache), resolve)));
  }

  /** Sends `msg` to node `to`, then gives the protocol its answer, or tells it the request was lost. */
  async #ask(to: string, msg: CacheMsg<Value>): Promise<void> {
    let answer: CacheMsg<Value> | undefined;
    try {
      answer = await within(this.#timing.timeoutMs, this.#call(to, msg), `${msg.kind} to ${to}`);
    } catch {
      answer = undefined;
    }
    this.#step((cache) => (answer ? cache.receive(to, answer) : cache.lost(msg.op)));
  }

  async #call(to: string, msg: CacheMsg<Value>): Promise<CacheMsg<Value>> {
    if (msg.kind === "got" || msg.kind === "wrote") throw new Error("not a request");
    const headers = new Headers({ "cf-cache-op": `${msg.op}` });
    if (msg.kind === "get" && msg.have)
      headers.set("cf-cache-have", `${msg.have[0]} ${msg.have[1]}`);
    const method = msg.kind === "get" ? "GET" : msg.kind === "put" ? "PUT" : "POST";
    const value = msg.kind === "put" ? msg.value : undefined;
    const request = new Request(`http://cache/${msg.key}`, {
      method,
      headers,
      ...(value && {
        body: new ReadableStream<Uint8Array>({
          async start(c) {
            for await (const chunk of value.read(0, value.size)) c.enqueue(chunk);
            c.close();
          },
        }),
        duplex: "half",
      }),
    } as RequestInit);
    // A home answers a match at once: no answer by then is a home out of reach, and a miss is
    // always allowed. A write's answer waits out leases, under the op's timeout.
    const answer =
      method === "GET"
        ? await within(MATCH_ANSWER_MS, this.#send(to, request), `match on ${to}`)
        : await this.#send(to, request);
    const words = (answer.headers.get(REPLY) ?? "").split(" ");
    const bad = async () => {
      await answer.body?.cancel().catch(() => {});
      return new Error(`answered ${answer.status} ${JSON.stringify(answer.headers.get(REPLY))}`);
    };
    if (answer.status !== 200) throw await bad();
    const op = msg.op;
    if (method === "GET") {
      if (words.length === 3 && words[0] === "value") {
        const n = count(words[2]);
        if (n === undefined) throw await bad();
        const version: CacheVersion = [words[1] as string, n];
        return {
          kind: "got",
          op,
          hit: { kind: "value", value: await spool(answer.body), version },
        };
      }
      if (words.length === 1 && words[0] === "same") {
        await answer.body?.cancel().catch(() => {});
        return { kind: "got", op, hit: { kind: "same" } };
      }
      if (words.length === 1 && words[0] === "miss") {
        await answer.body?.cancel().catch(() => {});
        return { kind: "got", op };
      }
      throw await bad();
    }
    await answer.body?.cancel().catch(() => {});
    if (
      words.length === 2 &&
      words[0] === "applied" &&
      (words[1] === "true" || words[1] === "false")
    )
      return { kind: "wrote", op, reply: { kind: "applied", had: words[1] === "true" } };
    if (words.length === 1 && words[0] === "not-home")
      return { kind: "wrote", op, reply: { kind: "not-home" } };
    if (words.length === 1 && words[0] === "inactive")
      return { kind: "wrote", op, reply: { kind: "inactive" } };
    throw await bad();
  }

  async get(key: string): Promise<CacheFile | undefined> {
    const done = await this.#run((cache) => cache.get(key));
    return done?.kind === "match" ? done.value : undefined;
  }

  draft(_key: string, record: AsyncIterable<Uint8Array>): Promise<CacheFile> {
    return spool(record);
  }

  async put(key: string, draft: CacheFile): Promise<boolean | undefined> {
    const value = draft instanceof Value ? draft : await spool(draft.read(0, draft.size));
    const done = await this.#run((cache) => cache.put(key, value));
    return done?.kind === "put" ? done.stored : undefined;
  }

  async delete(key: string, _now: bigint): Promise<boolean | undefined> {
    const done = await this.#run((cache) => cache.delete(key));
    return done?.kind === "delete" ? done.had : undefined;
  }

  async expire(key: string): Promise<void> {
    this.#step((cache) => cache.evict(key));
  }

  /**
   * A message from cluster node `from` (a request that names it as `forwardedBy`): its answer,
   * once the protocol replies. A malformed one fails.
   */
  async message(from: string, request: Request): Promise<Response> {
    const bad = () => new Error(`cluster cache: a malformed message from ${from}`);
    const op = count(request.headers.get("cf-cache-op") ?? undefined);
    if (op === undefined) throw bad();
    const haveText = request.headers.get("cf-cache-have");
    let have: CacheVersion | undefined;
    if (haveText !== null) {
      const space = haveText.indexOf(" ");
      const n = space < 0 ? undefined : count(haveText.slice(space + 1));
      if (n === undefined) throw bad();
      have = [haveText.slice(0, space), n];
    }
    const prefix = "http://cache/";
    if (!request.url.startsWith(prefix)) throw bad();
    const key = request.url.slice(prefix.length);
    let msg: CacheMsg<Value>;
    if (request.method === "GET") msg = { kind: "get", op, key, have };
    else if (request.method === "PUT")
      msg = { kind: "put", op, key, value: await spool(request.body) };
    else if (request.method === "POST") msg = { kind: "delete", op, key };
    else throw bad();
    const reply = await new Promise<CacheMsg<Value> | undefined>((resolve) => {
      this.#asked.get(`${from}\n${op}`)?.(undefined);
      this.#asked.set(`${from}\n${op}`, resolve);
      this.#step((cache) => deliver(cache, from, msg));
    });
    if (!reply) throw new Error(`cluster cache: no reply to ${from}`);
    let text: string;
    let body: Value | undefined;
    if (reply.kind === "got") {
      const hit = reply.hit;
      if (hit?.kind === "value") {
        text = `value ${hit.version[0]} ${hit.version[1]}`;
        body = hit.value;
      } else text = hit?.kind === "same" ? "same" : "miss";
    } else if (reply.kind === "wrote") {
      const r = reply.reply;
      text = r.kind === "applied" ? `applied ${r.had}` : r.kind;
    } else throw new Error("cluster cache: not a reply");
    const bytes = body;
    return new Response(
      bytes
        ? new ReadableStream<Uint8Array>({
            async start(c) {
              for await (const chunk of bytes.read(0, bytes.size)) c.enqueue(chunk);
              c.close();
            },
          })
        : null,
      { status: 200, statusText: "OK", headers: { [REPLY]: text } },
    );
  }

  /**
   * Stops serving: from now on this node is not active (it answers `inactive` and misses), as a
   * draining workerd node. It must stay in the cluster `leaveWaitMs` more, until the leases on
   * its copies ran out.
   */
  drain(): void {
    this.#draining = true;
    this.#step(() => {});
  }

  /** Stops the protocol: what waits on it ends with an outcome that is unknown. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#tick);
    for (const waiter of [...this.#ops.values()]) waiter(undefined);
    this.#ops.clear();
    for (const waiter of [...this.#asked.values()]) waiter(undefined);
    this.#asked.clear();
  }
}
