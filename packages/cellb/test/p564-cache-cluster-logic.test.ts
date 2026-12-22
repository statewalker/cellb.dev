import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type CacheDone,
  type CacheMsg,
  CLUSTER_CACHE_TIMING,
  ClusterCache,
  leaseWaitMs,
  nodeActive,
  viewFresh,
} from "../src/bindings/cache-cluster-logic.js";
import { successor, weight } from "../src/bucket/workerd-handoff.js";

// The cluster's Cache API protocol (bindings/cache-cluster-logic.ts), by workerd v1.20261217.1's
// own tests of it (src/workerd/server/cluster/logic/cache-test.rs), ported with their
// deterministic simulation: nodes with drifting clocks register, renew and list leases in a
// bucket, crash, leave, restart, lose the bucket and each other, while clients match, put and
// delete two keys on every node; messages are delayed, reordered and dropped; the checker holds
// the history to the protocol's safety rule. The simulation runs the same seeds as workerd's
// does and must come to the same histories (fixtures/cache-cluster/oracle.json, from workerd's
// crate). statewalker/cellb.dev#564.

const oracle = JSON.parse(
  readFileSync(new URL("./fixtures/cache-cluster/oracle.json", import.meta.url), "utf8"),
) as {
  seeds: {
    seed: number;
    ops: number;
    digest: string;
    remoteHits: number;
    joined: number;
    cutShort: number;
  }[];
  weights: [string, string, string][];
};

// workerd's lease::Timing::DEFAULT.
const L = { leaseMs: 20_000, intervalMs: 3_000, renewTimeoutMs: 4_000, maxSkewMs: 2_000 };
const LEASE = L.leaseMs;
/** A node fences this long before its lease expires. */
const SAFETY = 2 * L.maxSkewMs;
const RENEW = L.intervalMs;
const LIST = L.intervalMs;
/** The bucket's clock at the simulation's start. */
const BASE = 1_000_000;
/** How far a clock strays from its skew before it turns back. */
const WOBBLE = 50;
const T = CLUSTER_CACHE_TIMING;
const RUN = 240_000;
/** After this, no faults or lost messages. */
const QUIET = 120_000;
const SETTLED = QUIET + 30_000 + LEASE + T.joinMs + 5_000;
const KEYS = ["a", "b"] as const;
const MASK = (1n << 64n) - 1n;

/** xorshift64, as the simulation's. */
class Rng {
  s: bigint;
  constructor(seed: number) {
    this.s = ((BigInt(seed) * 0x9e3779b97f4a7c15n) & MASK) | 1n;
  }
  next(): bigint {
    let x = this.s;
    x ^= (x << 13n) & MASK;
    x ^= x >> 7n;
    x ^= (x << 17n) & MASK;
    this.s = x;
    return x;
  }
  below(n: number): number {
    return Number(this.next() % BigInt(n));
  }
  chance(perMille: number): boolean {
    return this.below(1000) < perMille;
  }
}

/** `skew_ms` in workerd's client.rs: the clock less the bucket's, from a response stamped at `date`. */
function skewMs(sent: number, received: number, date: number): number {
  if (received < date) return received - date;
  if (sent > date + 1000) return sent - date - 1000;
  return 0;
}

class Node {
  id: string;
  cache: ClusterCache<number>;
  alive = true;
  /** Local ms per 1,000 real ms, from the real and local times `at`. */
  rate: number;
  at: [number, number];
  skew: number;
  phase: number;
  estimate = 0;
  registering: number | undefined;
  registered: number | undefined;
  until: number | undefined;
  listed: number | undefined;
  listing: [number, number, number, string[]] | undefined;
  view: string[] = [];
  leave: number | undefined;
  nextRenew: number;
  nextList: number;
  ops = new Map<number, number>();

  constructor(id: string, rng: Rng, t: number) {
    this.rate = 990 + rng.below(21);
    this.phase = rng.below(1000);
    const max = L.maxSkewMs;
    const lo = -max + WOBBLE + 1;
    const hi = max - WOBBLE - 1;
    this.skew = lo + rng.below(hi - lo);
    this.id = id;
    this.cache = new ClusterCache(id, T);
    this.at = [t, BASE + t + this.skew];
    this.nextRenew = this.local(t);
    this.nextList = this.local(t);
  }

  local(t: number): number {
    return this.at[1] + Math.floor(((t - this.at[0]) * this.rate) / 1000);
  }

  wobble(t: number): void {
    const off = this.local(t) - (BASE + t) - this.skew;
    if ((off > WOBBLE && this.rate > 1000) || (off < -WOBBLE && this.rate < 1000)) {
      this.at = [t, this.local(t)];
      this.rate = 2000 - this.rate;
    }
  }

  answered(sent: number, stamp: number, received: number): void {
    this.estimate = skewMs(sent, received, BASE + stamp - this.phase);
  }
}

type Kind = { kind: "match" } | { kind: "put"; value: number } | { kind: "delete" };

interface Op {
  kind: Kind;
  key: string;
  issued: number;
  done?: [number, CacheDone<number>];
}

class Sim {
  rng: Rng;
  t = 0;
  nodes: Node[];
  incarnations: number[];
  records = new Map<string, { since: number; expires: number }>();
  net: [number, string, string, CacheMsg<number>][] = [];
  cut = new Map<string, number>();
  stalled = new Map<string, number>();
  parted: [string, string, number][] = [];
  losses: [number, string, number][] = [];
  safety = SAFETY;
  stalls = false;
  history: Op[] = [];
  values = 0;
  remoteHits = 0;
  joined = 0;
  cutShort = 0;

  constructor(seed: number, n: number) {
    this.rng = new Rng(seed);
    this.nodes = Array.from({ length: n }, (_, i) => new Node(`n${i}.0`, this.rng, 0));
    this.incarnations = Array.from({ length: n }, () => 0);
  }

  bucketOk(id: string): boolean {
    const until = this.cut.get(id);
    return until === undefined || until <= this.t;
  }

  writesOk(id: string): boolean {
    const until = this.stalled.get(id);
    return this.bucketOk(id) && (until === undefined || until <= this.t);
  }

  isParted(a: string, b: string): boolean {
    return this.parted.some(
      ([x, y, until]) => until > this.t && ((x === a && y === b) || (x === b && y === a)),
    );
  }

  /** Registration, renewal, listing and fencing, as the lease executor does them. */
  leases(i: number): void {
    const t = this.t;
    const node = this.nodes[i] as Node;
    const ok = this.bucketOk(node.id);
    const writes = this.writesOk(node.id);
    node.wobble(t);
    const now = node.local(t);
    if (node.leave !== undefined && node.leave <= now) {
      this.records.delete(node.id);
      node.alive = false;
      return;
    }
    if (node.registering !== undefined && node.registering <= t) {
      node.registering = undefined;
      if (ok) node.registered = now;
    }
    if (now >= node.nextRenew && node.registering === undefined) {
      node.nextRenew = now + RENEW;
      const lapsing = (u: number) => now + L.renewTimeoutMs + this.safety >= u;
      if (
        (node.until !== undefined && lapsing(node.until)) ||
        Math.abs(node.estimate) > L.maxSkewMs
      ) {
        this.restart(i);
        return;
      }
      const record = this.records.get(node.id);
      if (!writes) node.nextRenew = now + L.renewTimeoutMs;
      else if (record) {
        record.expires = now + LEASE;
        node.until = now + LEASE;
        node.answered(now, t, now);
        node.registered ??= now;
      } else {
        const apply = t + this.rng.below(300);
        const back = apply + this.rng.below(300);
        this.records.set(node.id, { since: apply, expires: now + LEASE });
        node.until = now + LEASE;
        node.registered = undefined;
        node.registering = back;
      }
    }
    if (now >= node.nextList && node.listing === undefined && ok) {
      node.nextList = now + LIST;
      const view = [...this.records]
        .filter(([, r]) => r.since <= t && r.expires > now)
        .map(([id]) => id)
        .sort();
      const back = t + 5 + this.rng.below(1_500);
      const stamp = t + this.rng.below(back - t + 1);
      node.listing = [back, now, stamp, view];
    }
    if (node.listing !== undefined && node.listing[0] <= t) {
      const [, start, stamp, view] = node.listing;
      node.listing = undefined;
      if (ok) {
        node.answered(start, stamp, now);
        node.listed = start;
        node.view = view;
      }
    }
    const wait = leaseWaitMs(T) + this.safety;
    const fenced = node.until === undefined || now + wait >= node.until;
    const fresh = !fenced && viewFresh(T, now, node.listed);
    const joined = nodeActive(T, now, node.listed, node.registered);
    const active = fresh && joined && node.leave === undefined;
    node.cache.set(now, [...node.view], fresh, active);
    node.cache.tick(now);
  }

  index(id: string): number | undefined {
    const i = this.nodes.findIndex((n) => n.alive && n.id === id);
    return i < 0 ? undefined : i;
  }

  flush(i: number): void {
    const node = this.nodes[i] as Node;
    const from = node.id;
    for (const send of node.cache.takeSends()) {
      const lost =
        send.to !== from && this.t < QUIET && (this.rng.chance(20) || this.isParted(from, send.to));
      if (lost) {
        // Sometimes the transport knows, a while later, and tells the node that sent the request.
        const asker = send.msg.kind === "got" || send.msg.kind === "wrote" ? send.to : from;
        if (this.rng.chance(500)) {
          const at = this.t + this.rng.below(3_000);
          this.losses.push([at, asker, send.msg.op]);
        }
        continue;
      }
      const delay =
        send.to === from
          ? 0
          : this.rng.chance(50)
            ? 100 + this.rng.below(3_000)
            : 1 + this.rng.below(100);
      this.net.push([this.t + delay, from, send.to, send.msg]);
    }
    for (const [op, done] of node.cache.takeDone()) {
      const h = node.ops.get(op);
      if (h === undefined) continue;
      node.ops.delete(op);
      (this.history[h] as Op).done = [this.t, done];
    }
  }

  deliver(): void {
    for (let round = 0; round < 1_000; round++) {
      const t = this.t;
      const due = this.net.filter((m) => m[0] <= t);
      this.net = this.net.filter((m) => m[0] > t);
      if (due.length === 0) return;
      // Shuffle: due messages arrive in any order.
      for (let k = due.length - 1; k >= 1; k--) {
        const j = this.rng.below(k + 1);
        [due[k], due[j]] = [due[j] as (typeof due)[number], due[k] as (typeof due)[number]];
      }
      for (const [, from, to, msg] of due) {
        const i = this.index(to);
        if (i === undefined) continue;
        if (msg.kind === "got" && msg.hit) this.remoteHits++;
        (this.nodes[i] as Node).cache.receive(from, msg);
        this.flush(i);
      }
    }
    throw new Error("messages never settle");
  }

  /** Tells nodes of the dropped messages whose time came (`lost`). */
  lossesDue(): void {
    const t = this.t;
    const due = this.losses.filter((l) => l[0] <= t);
    this.losses = this.losses.filter((l) => l[0] > t);
    for (const [, id, op] of due) {
      const i = this.index(id);
      if (i === undefined) continue;
      const node = this.nodes[i] as Node;
      const open = node.ops.has(op);
      node.cache.lost(op);
      this.flush(i);
      if (open && !node.ops.has(op)) this.cutShort++;
    }
  }

  client(): void {
    const alive = this.nodes.flatMap((n, i) => (n.alive ? [i] : []));
    const i = alive[this.rng.below(alive.length)] as number;
    const key = KEYS[this.rng.below(KEYS.length)] as string;
    const roll = this.rng.below(10);
    let kind: Kind;
    if (roll < 5) kind = { kind: "match" };
    else if (roll < 8) kind = { kind: "put", value: ++this.values };
    else kind = { kind: "delete" };
    const node = this.nodes[i] as Node;
    const cache = node.cache;
    const op =
      kind.kind === "match"
        ? cache.get(key)
        : kind.kind === "put"
          ? cache.put(key, kind.value)
          : cache.delete(key);
    if ([...cache.ops.values()].some(([, o]) => o.kind === "fetch" && o.joined.includes(op)))
      this.joined++;
    node.ops.set(op, this.history.length);
    this.history.push({ kind, key, issued: this.t });
    this.flush(i);
  }

  faults(): void {
    const n = this.nodes.length;
    const i = this.rng.below(n);
    const node = this.nodes[i] as Node;
    const alive = this.nodes.filter((x) => x.alive && x.leave === undefined).length;
    const [crash, leave, cut] = this.stalls ? [0, 0, 0] : [2, 20, 2];
    if (this.rng.chance(crash) && node.alive && alive > 1) {
      // A crash: its ops never finish, its record lingers.
      node.alive = false;
    } else if (this.rng.chance(leave) && node.alive && node.cache.leases.size > 0 && alive > 1) {
      // A clean stop that matters, with copies out: the node expires its record once they ran out.
      node.leave ??= node.local(this.t) + leaseWaitMs(T);
    } else if (this.rng.chance(10) && !node.alive) {
      this.restart(i);
    } else if (this.rng.chance(cut)) {
      this.cut.set(node.id, this.t + 1_000 + this.rng.below(30_000));
    } else if (this.rng.chance(2)) {
      // Renewals fail and listings succeed: the lease fences.
      this.stalled.set(node.id, this.t + 1_000 + this.rng.below(30_000));
    } else if (this.rng.chance(3)) {
      const j = this.rng.below(n);
      const until = this.t + 500 + this.rng.below(10_000);
      this.parted.push([node.id, (this.nodes[j] as Node).id, until]);
    }
  }

  restart(i: number): void {
    (this.incarnations[i] as number)++;
    this.nodes[i] = new Node(`n${i}.${this.incarnations[i]}`, this.rng, this.t);
  }

  run(until: number): void {
    while (this.t < until) {
      this.t += 1 + this.rng.below(20);
      if (this.t < QUIET) this.faults();
      for (let i = 0; i < this.nodes.length; i++) {
        if ((this.nodes[i] as Node).alive) {
          this.leases(i);
          this.flush(i);
        }
      }
      this.deliver();
      this.lossesDue();
      if (this.rng.chance(300)) this.client();
    }
  }

  /** Runs without faults or clients for `ms`. */
  quiet(ms: number): void {
    const end = this.t + ms;
    while (this.t < end) {
      this.t += 10;
      for (let i = 0; i < this.nodes.length; i++) {
        if ((this.nodes[i] as Node).alive) {
          this.leases(i);
          this.flush(i);
        }
      }
      this.deliver();
      this.lossesDue();
    }
  }

  /** `kind` on `key` at node `i`, run until done. */
  op(i: number, kind: Kind, key: string): CacheDone<number> {
    const node = this.nodes[i] as Node;
    const op =
      kind.kind === "match"
        ? node.cache.get(key)
        : kind.kind === "put"
          ? node.cache.put(key, kind.value)
          : node.cache.delete(key);
    const h = this.history.length;
    node.ops.set(op, h);
    this.history.push({ kind, key, issued: this.t });
    this.flush(i);
    this.deliver();
    while ((this.history[h] as Op).done === undefined) this.quiet(10);
    return ((this.history[h] as Op).done as [number, CacheDone<number>])[1];
  }

  /** The module's safety rule over the history, and every write done once quiet. */
  check(seed: number): void {
    const putOf = new Map<number, Op>();
    for (const op of this.history) if (op.kind.kind === "put") putOf.set(op.kind.value, op);
    // Writes that took effect: (key, issued, done).
    const writes: [string, number, number][] = [];
    for (const op of this.history) {
      const d = op.done;
      if (!d) continue;
      if (
        (d[1].kind === "put" && d[1].stored === true) ||
        (d[1].kind === "delete" && d[1].had !== undefined)
      )
        writes.push([op.key, op.issued, d[0]]);
    }
    for (const m of this.history) {
      const d = m.done?.[1];
      if (d?.kind !== "match" || d.value === undefined) continue;
      const v = d.value;
      const p = putOf.get(v) as Op;
      expect(p.key, `seed ${seed}`).toBe(m.key);
      const pd = p.done;
      if (pd?.[1].kind === "put" && pd[1].stored === false)
        throw new Error(`seed ${seed}: match returned ${v}, which was never stored`);
      // A put that never said it stored is concurrent with all after.
      if (!(pd?.[1].kind === "put" && pd[1].stored === true)) continue;
      const stored = pd[0];
      for (const [key, issued, done] of writes)
        if (key === m.key && issued > stored && done < m.issued)
          throw new Error(
            `seed ${seed}: match at ${m.issued} returned ${v} (stored ${stored}), overwritten by a write issued ${issued} done ${done}`,
          );
    }
    for (const op of this.history) {
      const late = op.issued + T.timeoutMs > RUN;
      if (op.issued < SETTLED || late || op.kind.kind === "match") continue;
      const d = op.done?.[1];
      const ok =
        (d?.kind === "put" && d.stored === true) || (d?.kind === "delete" && d.had !== undefined);
      if (!ok)
        throw new Error(
          `seed ${seed}: write ${op.kind.kind} at ${op.issued} failed when quiet: ${JSON.stringify(op.done)}`,
        );
    }
  }
}

/** One line per op, as the oracle digests them. */
function line(op: Op): string {
  const kind = op.kind.kind === "match" ? "m" : op.kind.kind === "put" ? `p${op.kind.value}` : "d";
  const bool = (b: boolean | undefined) => (b === true ? "t" : b === false ? "f" : "-");
  let done = "-";
  if (op.done) {
    const [at, d] = op.done;
    done =
      d.kind === "match"
        ? `${at} m${d.value === undefined ? "-" : d.value}`
        : d.kind === "put"
          ? `${at} p${bool(d.stored)}`
          : `${at} d${bool(d.had)}`;
  }
  return `${kind} ${op.key} ${op.issued} ${done}`;
}

/** FNV-1a 64 over each line and its newline, as hex. */
function digest(history: Op[]): string {
  let h = 0xcbf29ce484222325n;
  const encoder = new TextEncoder();
  for (const op of history)
    for (const b of [...encoder.encode(line(op)), 10])
      h = ((h ^ BigInt(b)) * 0x100000001b3n) & MASK;
  return h.toString(16).padStart(16, "0");
}

const match = { kind: "match" } as const;
const del = { kind: "delete" } as const;
const put = (value: number) => ({ kind: "put", value }) as const;

describe("the cluster's Cache API protocol (workerd's cache-test.rs)", () => {
  it("weighs names as workerd's handoff does", () => {
    for (const [key, node, w] of oracle.weights)
      expect(weight(key, node), `${key} ${node}`).toBe(BigInt(w));
    expect(successor("a", [])).toBeUndefined();
    const nodes = ["n0.0", "n1.0", "x", "0123456789abcdef0123456789abcdef"];
    for (const [key] of oracle.weights) {
      const best = nodes.reduce((a, b) => (weight(key, b) > weight(key, a) ? b : a));
      expect(successor(key, nodes)).toBe(best);
    }
  });

  it("timing keeps one node serving a key", () => {
    // Real ms for `ms` on the slowest and the fastest clock.
    const slow = (ms: number) => Math.floor((ms * 1_000) / 990);
    const fast = (ms: number) => Math.floor((ms * 1_000) / 1_010);
    expect(fast(T.joinMs)).toBeGreaterThan(slow(T.staleMs) + 2_100);
    expect(fast(LEASE)).toBeGreaterThan(slow(LEASE - SAFETY));
    expect(fast(leaseWaitMs(T))).toBeGreaterThan(slow(T.leaseMs));
    expect(LEASE - slow(LEASE - SAFETY)).toBeGreaterThan(slow(T.leaseMs));
    expect(fast(T.joinMs)).toBeGreaterThan(slow(T.staleMs) + 2_100 + slow(leaseWaitMs(T)));
  });

  it("a write invalidates every near copy", () => {
    const sim = new Sim(1, 3);
    // Past `QUIET`, where no message is lost.
    sim.quiet(QUIET);
    const home = sim.nodes[0]?.cache.homeOf("a");
    const w = sim.nodes.findIndex((n) => n.id !== home);
    expect(sim.op(w, put(7), "a")).toEqual({ kind: "put", stored: true });
    for (let i = 0; i < 3; i++) expect(sim.op(i, match, "a")).toEqual({ kind: "match", value: 7 });
    // Now near copies: no message needed.
    const fetched = sim.remoteHits;
    for (let i = 0; i < 3; i++) expect(sim.op(i, match, "a")).toEqual({ kind: "match", value: 7 });
    expect(sim.remoteHits).toBe(fetched);
    const d = (w + 1) % 3;
    expect(sim.op(d, del, "a")).toEqual({ kind: "delete", had: true });
    for (let i = 0; i < 3; i++)
      expect(sim.op(i, match, "a")).toEqual({ kind: "match", value: undefined });
    expect(sim.op(d, del, "a")).toEqual({ kind: "delete", had: false });
  });

  it("a near copy goes ten leases after its own", () => {
    const sim = new Sim(1, 3);
    sim.quiet(QUIET);
    const home = sim.nodes[0]?.cache.homeOf("a");
    const w = sim.nodes.findIndex((n) => n.id !== home);
    expect(sim.op(w, put(7), "a")).toEqual({ kind: "put", stored: true });
    expect(sim.op(w, match, "a")).toEqual({ kind: "match", value: 7 });
    // Past its lease it renews by version, without the value.
    sim.quiet(2 * T.leaseMs);
    const fetched = sim.remoteHits;
    expect(sim.op(w, match, "a")).toEqual({ kind: "match", value: 7 });
    expect(sim.nodes[w]?.cache.near.has("a")).toBe(true);
    sim.quiet(11 * T.leaseMs);
    expect(sim.nodes[w]?.cache.near.has("a")).toBe(false);
    expect(sim.op(w, match, "a")).toEqual({ kind: "match", value: 7 });
    expect(sim.remoteHits).toBeGreaterThan(fetched);
  });

  it("a node drops what its view moves away", () => {
    const sim = new Sim(2, 3);
    sim.quiet(40_000);
    const old = sim.nodes[0]?.cache.homeOf("a") as string;
    const h = sim.nodes.findIndex((n) => n.id === old);
    expect(sim.op(h, put(1), "a")).toEqual({ kind: "put", stored: true });
    // A node joins that outranks every other for "a", stores a value there and dies; "a" goes
    // back to its old home, which must not serve 1.
    const ids = sim.nodes.map((n) => n.id);
    const top = (id: string) => ids.every((o) => weight("a", id) > weight("a", o));
    const id = Array.from({ length: 10_000 }, (_, i) => `j${i}`).find(top) as string;
    sim.nodes.push(new Node(id, sim.rng, sim.t));
    sim.incarnations.push(0);
    sim.quiet(40_000);
    const j = sim.nodes.length - 1;
    expect(sim.nodes[h]?.cache.homeOf("a")).toBe(id);
    expect(sim.op(j, put(2), "a")).toEqual({ kind: "put", stored: true });
    (sim.nodes[j] as Node).alive = false;
    sim.quiet(40_000);
    expect(sim.nodes[h]?.cache.homeOf("a")).toBe(old);
    expect(sim.op(h, match, "a")).toEqual({ kind: "match", value: undefined });
  });

  it("a lost request ends a match or put at once", () => {
    const a = new ClusterCache<number>("a", T);
    const view = ["a", "b"];
    a.set(0, view, true, true);
    const key = Array.from({ length: 64 }, (_, i) => `k${i}`).find(
      (k) => a.homeOf(k) === "b",
    ) as string;
    let get = a.get(key);
    a.receive("b", { kind: "got", op: get, hit: { kind: "value", value: 1, version: ["b", 1] } });
    expect(a.takeDone()).toEqual([[get, { kind: "match", value: 1 }]]);
    // The near copy ran out, and its renewal is lost: no value.
    a.set(T.leaseMs, view, true, true);
    get = a.get(key);
    a.lost(get);
    expect(a.takeDone()).toEqual([[get, { kind: "match", value: undefined }]]);
    // Its late answer is ignored.
    a.receive("b", { kind: "got", op: get, hit: { kind: "same" } });
    expect(a.takeDone()).toEqual([]);
    const p = a.put(key, 2);
    a.lost(p);
    expect(a.takeDone()).toEqual([[p, { kind: "put", stored: undefined }]]);
    // A delete waits for its answer, or for its target to leave the view.
    const d = a.delete(key);
    a.lost(d);
    expect(a.takeDone()).toEqual([]);
    a.receive("b", { kind: "wrote", op: d, reply: { kind: "applied", had: true } });
    expect(a.takeDone()).toEqual([[d, { kind: "delete", had: true }]]);
  });

  it("the simulation comes to workerd's histories, and holds the safety rule", () => {
    for (const want of oracle.seeds) {
      const sim = new Sim(want.seed, 3 + (want.seed % 3));
      sim.run(RUN);
      sim.check(want.seed);
      expect(
        {
          seed: want.seed,
          ops: sim.history.length,
          digest: digest(sim.history),
          remoteHits: sim.remoteHits,
          joined: sim.joined,
          cutShort: sim.cutShort,
        },
        `seed ${want.seed}`,
      ).toEqual(want);
    }
  }, 120_000);

  it("the simulation holds the safety rule over workerd's 30 seeds", () => {
    let remoteHits = 0;
    let joined = 0;
    let cutShort = 0;
    let matches = 0;
    const seeds = 30;
    for (let seed = 0; seed < seeds; seed++) {
      const sim = new Sim(seed, 3 + (seed % 3));
      sim.run(RUN);
      sim.check(seed);
      remoteHits += sim.remoteHits;
      joined += sim.joined;
      cutShort += sim.cutShort;
      matches += sim.history.filter(
        (op) => op.done?.[1].kind === "match" && op.done[1].value !== undefined,
      ).length;
    }
    // Not vacuous: entries are fetched from homes and hit, and lost messages end ops early.
    expect(remoteHits).toBeGreaterThan(seeds);
    expect(joined).toBeGreaterThan(seeds);
    expect(cutShort).toBeGreaterThan(seeds);
    expect(matches).toBeGreaterThan(seeds * 50);
  }, 300_000);
});
