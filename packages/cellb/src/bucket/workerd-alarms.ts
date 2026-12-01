import type { ObjectStore } from "./object-store.js";
import { ascendingKey, parseAscendingKey } from "./workerd-format.js";

/**
 * workerd's alarm index (workerd `server/cluster/alarms.rs`), so alarms move with objects
 * between CellB and workerd nodes, and survivors fire the alarms of a node that died with its
 * objects idle.
 *
 *   v1/alarms/<node>/<at ms>/<namespace>/<actor>/<seq>     body: the object's name, or empty
 *
 * An entry says `node` wakes `actor` no later than `at`: it may be early or stale, never late,
 * since waking an object whose alarm moved or went is a no-op. A node indexes an earlier alarm
 * before the commit setting it is acknowledged, and moves later or cleared ones in `tidy`. The
 * nodes with no live lease are dead: each live node adopts its share of their entries (the live
 * node with the highest SHA-256 of `node \0 namespace \0 actor`), indexing it under itself before
 * deleting it there.
 */
export interface AlarmEntry {
  at: number;
  namespace: string;
  actor: string;
  seq: number;
}
interface Armed {
  indexed?: AlarmEntry;
  want?: number;
  name?: string;
}
/** An alarm this node took over from a dead one. */
export interface AdoptedAlarm {
  namespace: string;
  actor: string;
  name?: string;
  at: number;
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const V1 = "v1/";
const keyOf = (node: string, e: AlarmEntry) =>
  `${V1}alarms/${node}/${ascendingKey(e.at)}/${e.namespace}/${e.actor}/${ascendingKey(e.seq)}`;

export class WorkerdAlarmIndex {
  readonly #store: ObjectStore;
  readonly #node: string;
  readonly #armed = new Map<string, Armed>();
  #stale: AlarmEntry[] = [];
  #seq = 0;

  constructor(store: ObjectStore, node: string) {
    this.#store = store;
    this.#node = node;
  }

  /** Index an object's alarm (null: cleared). Resolves once an earlier or new one is written. */
  arm(namespace: string, actor: string, name: string | undefined, at: number | null) {
    return this.#armWith(namespace, actor, name, () => (at === null ? undefined : at));
  }
  /** The alarm an object came with as it opened here: only ever earlier. */
  opened(namespace: string, actor: string, name: string | undefined, at: number) {
    return this.#armWith(namespace, actor, name, (want) =>
      want === undefined ? at : Math.min(want, at),
    );
  }
  async #armWith(
    namespace: string,
    actor: string,
    name: string | undefined,
    want: (cur: number | undefined) => number | undefined,
  ): Promise<void> {
    const k = `${namespace}/${actor}`;
    const a = this.#armed.get(k) ?? {};
    this.#armed.set(k, a);
    a.want = want(a.want);
    a.name = name; // as workerd: the arm says the name, none included
    const at = a.want;
    if (at === undefined || (a.indexed && a.indexed.at <= at)) return; // later or cleared: tidy
    await this.#put(namespace, actor, at, a.name);
  }
  #entry(namespace: string, actor: string, at: number): AlarmEntry {
    return { at, namespace, actor, seq: ++this.#seq };
  }
  async #put(namespace: string, actor: string, at: number, name?: string) {
    const e = this.#entry(namespace, actor, at);
    await this.#store.put(keyOf(this.#node, e), enc.encode(name ?? ""));
    const k = `${namespace}/${actor}`;
    const a = this.#armed.get(k) ?? {};
    this.#armed.set(k, a);
    // Keep the earlier of the one written and the one indexed meanwhile.
    if (a.indexed && a.indexed.at <= at) this.#stale.push(e);
    else {
      if (a.indexed) this.#stale.push(a.indexed);
      a.indexed = e;
    }
  }

  /** Moves later alarms' entries, deletes cleared and stale ones, writes failed ones again. */
  async tidy(): Promise<void> {
    for (const [k, a] of [...this.#armed]) {
      if (!a.indexed && a.want === undefined) {
        this.#armed.delete(k);
        continue;
      }
      if (a.indexed?.at === a.want) continue;
      const [namespace, actor] = k.split("/");
      const before = a.indexed;
      const want = a.want;
      const next = want === undefined ? undefined : this.#entry(namespace, actor, want);
      try {
        if (next) await this.#store.put(keyOf(this.#node, next), enc.encode(a.name ?? ""));
      } catch {
        continue; // again next round
      }
      if (a.indexed === before && a.want === want) {
        if (before) this.#stale.push(before);
        a.indexed = next;
      } else if (next) this.#stale.push(next); // armed meanwhile: the next tidy moves it
      if (!a.indexed && a.want === undefined) this.#armed.delete(k);
    }
    const stale = this.#stale;
    this.#stale = [];
    for (const e of stale)
      await this.#store.delete(keyOf(this.#node, e)).catch(() => this.#stale.push(e));
  }

  /** `node`'s entries, earliest first. */
  async list(node: string): Promise<AlarmEntry[]> {
    const under = `${V1}alarms/${node}/`;
    const out: AlarmEntry[] = [];
    for (const key of await this.#store.list(under)) {
      const parts = key.slice(under.length).split("/");
      if (parts.length !== 4) continue;
      out.push({
        at: parseAscendingKey(parts[0]),
        namespace: parts[1],
        actor: parts[2],
        seq: parseAscendingKey(parts[3]),
      });
    }
    return out.sort((a, b) => a.at - b.at);
  }
  /** The nodes with entries. */
  async nodes(): Promise<string[]> {
    const under = `${V1}alarms/`;
    const nodes = new Set<string>();
    for (const key of await this.#store.list(under))
      nodes.add(key.slice(under.length).split("/")[0]);
    return [...nodes];
  }

  /** Take this node's share of `dead` nodes' entries among the `serving` ones. */
  async adopt(serving: string[], dead: string[]): Promise<AdoptedAlarm[]> {
    const adopted: AdoptedAlarm[] = [];
    for (const node of dead) {
      if (node === this.#node) continue;
      let entries: AlarmEntry[];
      try {
        entries = await this.list(node);
      } catch {
        continue;
      }
      for (const e of entries) {
        if ((await assignee(serving, e)) !== this.#node) continue;
        try {
          const body = await this.#store.get(keyOf(node, e));
          const name = body?.body.length ? dec.decode(body.body) : undefined;
          const k = `${e.namespace}/${e.actor}`;
          const indexed = this.#armed.get(k)?.indexed?.at;
          if (indexed === undefined || e.at < indexed)
            await this.#put(e.namespace, e.actor, e.at, name);
          const a = this.#armed.get(k) ?? {};
          a.want = a.want === undefined ? e.at : Math.min(a.want, e.at);
          a.name ??= name;
          this.#armed.set(k, a);
          await this.#store.delete(keyOf(node, e)).catch(() => {});
          adopted.push({ namespace: e.namespace, actor: e.actor, name, at: e.at });
        } catch {
          // stays where it is, for the next round
        }
      }
    }
    return adopted;
  }

  /** The alarms this node indexes: what it should wake. */
  wanted(): { namespace: string; actor: string; name?: string; at: number }[] {
    const out = [];
    for (const [k, a] of this.#armed) {
      if (a.want === undefined) continue;
      const [namespace, actor] = k.split("/");
      out.push({ namespace, actor, name: a.name, at: a.want });
    }
    return out;
  }
  /** Whether this node indexes any alarm (its record must then outlive it: workerd's rule). */
  get holding(): boolean {
    return [...this.#armed.values()].some((a) => a.indexed);
  }
}

/** Rendezvous hashing: the live node with the highest SHA-256 of node, namespace and actor. */
export async function assignee(live: string[], e: { namespace: string; actor: string }) {
  let best: string | undefined;
  let bestHash: Uint8Array | undefined;
  for (const node of live) {
    const h = new Uint8Array(
      await crypto.subtle.digest("SHA-256", enc.encode(`${node}\0${e.namespace}\0${e.actor}`)),
    );
    if (!bestHash || compare(h, bestHash) > 0) {
      best = node;
      bestHash = h;
    }
  }
  return best;
}
function compare(a: Uint8Array, b: Uint8Array) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
