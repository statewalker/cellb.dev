/**
 * The page side of the fragment host in a browser (#191): this tab takes part in running the
 * origin's one pool of shard workers (`serveFragmentShard`), each of which holds every fragment the
 * tabs added. The shards are balanced over the tabs as a project's are (`joinProjectShards`), and
 * the ServiceWorker's router (`installProjectRouter`) sends the requests of project `name` (its
 * `<basePath><name>/…`, or every path when it is the router's root project) to them. A shard hands
 * each to the ingress fragment's Worker with its URL unchanged (statewalker/cellb.dev#447): that
 * Worker, the client's code, routes it, as on workerd.
 *
 * The shards hold one fragment set for the origin (statewalker/cellb.dev#246): the fragments every
 * open tab has enabled. The tabs tell each other theirs over a BroadcastChannel, so a fragment
 * added in one tab only is loaded in the shards the other tabs run too, and a tab that opens learns
 * the set before it starts any shard (a shard loads every fragment before the router reaches it).
 * A fragment leaves the shards once no open tab has it enabled. Which fragments are served is the
 * ServiceWorker's table, from every tab's own fragments, as before.
 */
import {
  clearHandOver,
  handedOverError,
  handOverOf,
  markHandOver,
} from "./browser-fragment-handovers.js";
import { markRemoval, REMOVALS_CHANNEL, shardsPending } from "./browser-fragment-removals.js";
import {
  FRAGMENT_ADD,
  FRAGMENT_EXPORT,
  FRAGMENT_IMPORT,
  FRAGMENT_REMOVE,
  FRAGMENT_SHARD_INIT,
  FRAGMENT_TABLE,
  type FragmentPoolsExport,
  type FragmentPoolsImport,
  type FragmentShardAdd,
  type FragmentShardInit,
  type FragmentShardRemove,
  type FragmentState,
  type FragmentTable,
  NEED_FRAGMENT_TABLE,
} from "./browser-tab-protocol.js";
import {
  type AskShard,
  joinShardPool,
  type ProjectTabs,
  type ProjectTabsOptions,
} from "./browser-tabs.js";
import type { CellFile, HandOver } from "./cell-files.js";

/** A fragment's server half, as the tabs add it. */
export type BrowserFragment = Omit<FragmentShardAdd, "type" | "id">;

export interface FragmentTabsOptions
  extends Pick<
    ProjectTabsOptions,
    "shards" | "serviceWorker" | "onChange" | "checkMs" | "drainMs"
  > {
  /**
   * Starts the worker of one shard; its script calls `serveFragmentShard`. `exportData` and
   * `importData` start one with `-1`, for themselves, and end it when they are done.
   */
  spawn: (shard: number) => Worker;
  /**
   * How long `remove(id, { withData: true })` waits for the other tabs' shards to delete the
   * fragment's data (10 s); a shard that has not by then deletes it when it next starts.
   */
  removeWaitMs?: number;
  /**
   * The pool's project name in the ServiceWorker's router: it serves `<basePath><name>/…` (or
   * every path, as its root project) from these shards. The fragments' storage does not depend on
   * it.
   */
  name: string;
  /**
   * The fragment whose Worker takes every request of the pool, with its URL unchanged
   * (statewalker/cellb.dev#447). Without one, a request answers 404; while it is disabled, 503.
   */
  ingress?: string;
  /**
   * The fragments' storage format: ids and tables, and in workerd's each shard's OPFS pool laid
   * out as `workerd serve --data-dir` (statewalker/cellb.dev#274). Every tab of the pool must give
   * the same. Default: the one a fragment's shard pool holds (celld's, deprecated, for data an
   * older CellB kept so, with a warning), else workerd's.
   */
  format?: "celld" | "workerd";
  /**
   * Where fragments this host does not serve are (#192): a service binding to one of them goes to
   * that host's link endpoint (`url:<endpoint>`) over HTTP, from the shard. Unlisted fragments
   * are local.
   */
  routes?: FragmentShardInit["routes"];
}

/** What a shard reports when it loads a fragment (`ProjectRuntime`'s `unsupported` and `warnings`). */
export interface FragmentReport {
  unsupported: string[];
  warnings: string[];
}

export interface FragmentTabs extends ProjectTabs {
  /**
   * Load a fragment in every shard this tab runs, and in those it starts later. Resolves with what
   * its configuration declares that this host does not support, and what CellB runs differently
   * from workerd for it (`ProjectRuntime.warnings`): the first shard's answer.
   */
  add(id: string, fragment: BrowserFragment): Promise<FragmentReport>;
  /**
   * Stop a fragment in the shards this tab runs; its data is kept. The ServiceWorker then answers
   * 404 for it, without waking a shard, unless another tab still has it.
   */
  remove(id: string, options?: { withData?: boolean }): Promise<void>;
  /**
   * Stop a fragment and keep it known as disabled: the ServiceWorker answers 503 for it, without
   * waking a shard, unless another tab has it enabled. Its data is kept.
   */
  disable(id: string): Promise<void>;
  /** Load a disabled fragment again. */
  enable(id: string): Promise<FragmentReport>;
  /** The fragments this tab added (enabled or disabled), in order. */
  ids(): string[];
  /** The fragment's state in this tab, or undefined if it never added it. */
  state(id: string): FragmentState | undefined;
  /**
   * A fragment's cell databases from every shard's pool, to move it to another host
   * (statewalker/cellb.dev#261, as `FragmentHost.exportData` on Node): `[file name, bytes]`, for
   * `importData` there or a Node host's. Only while no open tab has it enabled, so no database is
   * read half written. With `handOver` it is marked as handed over first: no tab enables or adds
   * it again, now or after a reload, until `reactivate(id)` or `remove(id, { withData: true })`.
   */
  exportData(id: string, options?: { handOver?: boolean | HandOver }): Promise<CellFile[]>;
  /**
   * Writes a fragment's exported cell databases into the pools of the shards that will own its
   * objects, before it is added (or while it is disabled in every tab). Refuses a fragment that
   * holds cells, or was handed over, unless `overwrite`, which replaces them (and lifts the
   * hand-over). Returns the names written.
   */
  importData(
    id: string,
    files: readonly CellFile[],
    options?: { overwrite?: boolean },
  ): Promise<string[]>;
  /** The fragment's hand-over, or undefined when it was not handed over. */
  handedOver(id: string): Promise<HandOver | undefined>;
  /**
   * Lifts a hand-over (a move rolled back): the fragment runs on its kept data again. One this tab
   * has disabled is enabled.
   */
  reactivate(id: string): Promise<FragmentReport | undefined>;
}

/** The tabs' fragment sets (statewalker/cellb.dev#246). */
const SET_CHANNEL = "cellb:fragment-set";
/** How long a tab that joins waits for the other tabs' sets before it starts shards. */
const HELLO_MS = 250;
type SetMessage =
  | { kind: "hello"; from: string }
  | { kind: "have"; from: string; to?: string; list: [string, BrowserFragment, number][] }
  | { kind: "loaded"; from: string; to: string; ids: string[] }
  | { kind: "drop"; from: string; id: string; disabled?: boolean }
  | { kind: "bye"; from: string };
/** How long an `add` waits for the other tabs to load the fragment in their shards. */
const LOADED_MS = 10_000;
/** How long the tab waits for the ServiceWorker to answer a table before it sends it again. */
const ACK_MS = 2_000;
/**
 * How long a `disable` waits for the ServiceWorker to take its table (statewalker/cellb.dev#362):
 * the shards let the fragment go only once the router answers 503 for it.
 */
const DISABLE_ACK_MS = 15_000;
/** The Web Lock a tab holds while it is open: the others learn it went when they get it. */
const presenceLock = (tab: string) => `${SET_CHANNEL}:${tab}`;
/** A tab's copy of a fragment, and when it was added: the newest copy is the one the shards run. */
type Copy = { fragment: BrowserFragment; stamp: number };

/** A fragment id: a path segment of lowercase letters, digits, `.`, `_` and `-`. */
const FRAGMENT_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export async function joinFragmentShards(opts: FragmentTabsOptions): Promise<FragmentTabs> {
  const fragments = new Map<string, BrowserFragment>();
  // Fragments disabled in this tab: known to the router (503), loaded in no shard.
  const disabled = new Map<string, BrowserFragment>();
  // Every fragment this tab knows, in the order it was added, with its state.
  const states = new Map<string, FragmentState>();
  /** When each fragment was last added in this tab (`Date.now() * 1000`). */
  const addedAt = new Map<string, number>();
  // The fragments other open tabs have enabled, by tab: loaded in the shards this tab runs too.
  const me = crypto.randomUUID();
  const foreign = new Map<string, Map<string, Copy>>();
  /**
   * The copy of a fragment the shards run: the newest of this tab's and the other tabs', so a
   * fragment updated in one tab replaces the older copy everywhere.
   */
  const newest = (id: string): Copy | undefined => {
    const own = fragments.get(id);
    let best: Copy | undefined = own ? { fragment: own, stamp: addedAt.get(id) ?? 0 } : undefined;
    for (const c of foreign.get(id)?.values() ?? []) if (!best || c.stamp > best.stamp) best = c;
    return best;
  };
  /** Every fragment the shards hold: this tab's enabled ones, then the other tabs'. */
  const shardSet = () => [...new Set([...fragments.keys(), ...foreign.keys()])];

  /**
   * Tells the ServiceWorker this tab's table (by default its current one), and waits until it has
   * it. Without `mustAckMs`, a router that does not answer in ACK_MS is taken to be an older one
   * that never answers. With it, the table is sent again until the router answers, and it throws
   * once `mustAckMs` passed: a caller that unloads shards next must know the router took it.
   */
  const announce = async (fragmentsOf?: FragmentTable["fragments"], mustAckMs?: number) => {
    const until = mustAckMs === undefined ? undefined : Date.now() + mustAckMs;
    for (let first = true; ; first = false) {
      const sw = await opts.serviceWorker();
      // A pool closed meanwhile sent its last table (null): a resend must not follow it.
      if (!first && closing.signal.aborted) throw new Error("the fragment pool closed");
      const { port1, port2 } = new MessageChannel();
      const acked = new Promise<boolean>((resolve) => {
        port1.onmessage = () => resolve(true);
        setTimeout(() => resolve(false), ACK_MS);
      });
      sw.postMessage(
        {
          type: FRAGMENT_TABLE,
          pool: opts.name,
          ...(opts.ingress !== undefined ? { ingress: opts.ingress } : {}),
          fragments: fragmentsOf === undefined ? Object.fromEntries(states) : fragmentsOf,
        } satisfies FragmentTable,
        [port2],
      );
      const answered = await acked;
      port1.close();
      if (answered || until === undefined) return;
      if (Date.now() >= until)
        throw new Error(
          `the ServiceWorker did not take this tab's fragment table in ${mustAckMs} ms`,
        );
    }
  };
  const onNeedTable = (e: MessageEvent) => {
    if (e.data?.type === NEED_FRAGMENT_TABLE) void announce().catch(() => {});
  };
  navigator.serviceWorker.addEventListener("message", onNeedTable);
  // Per running worker, each fragment's load as it was sent, and which copy: set at once, so a
  // copy is sent once, and a removal waits for a load still in flight.
  type Held = Map<string, { stamp: number; loading: Promise<FragmentReport> }>;
  const workers = new Map<number, { worker: Worker; held: Held }>();
  let ask!: AskShard;

  /**
   * Loads the newest copy of `id` in a worker, once: an older copy it holds is let go first.
   * Resolves with its unsupported configuration and its warnings.
   */
  const load = (worker: Worker, held: Held, id: string): Promise<FragmentReport> => {
    const want = newest(id);
    if (!want) return Promise.resolve({ unsupported: [], warnings: [] });
    const known = held.get(id);
    if (known && known.stamp === want.stamp) return known.loading;
    const loading = (async () => {
      if (known) {
        await known.loading.catch(() => {});
        const removed = await ask(worker, { type: FRAGMENT_REMOVE, id });
        if (!removed.ok) throw new Error(removed.error);
      }
      const answer = await ask(worker, {
        type: FRAGMENT_ADD,
        id,
        ...want.fragment,
      } satisfies FragmentShardAdd);
      if (!answer.ok) throw new Error(answer.error);
      return { unsupported: answer.unsupported ?? [], warnings: answer.warnings ?? [] };
    })();
    held.set(id, { stamp: want.stamp, loading });
    loading.catch(() => {
      if (held.get(id)?.loading === loading) held.delete(id);
    });
    return loading;
  };

  /** Loads every fragment in a worker; one that fails is reported, and the others still load. */
  const loadAll = async (worker: Worker, held: Held, shard: number) => {
    for (const id of shardSet()) {
      try {
        const { unsupported, warnings } = await load(worker, held, id);
        if (unsupported.length)
          console.warn(
            `cellb: fragment ${id} (shard ${shard}): unsupported: ${unsupported.join("; ")}`,
          );
        for (const warning of warnings)
          console.warn(`cellb: fragment ${id} (shard ${shard}): warning: ${warning}`);
      } catch (err) {
        console.error(
          `cellb: fragment ${id} failed in shard ${shard}: ${(err as Error)?.message ?? err}`,
        );
      }
    }
  };

  // The other tabs' fragment sets, before this tab starts a shard: a newcomer that has added
  // nothing yet must not take over shards with none of the origin's fragments in them.
  const set = new BroadcastChannel(SET_CHANNEL);
  const post = (m: SetMessage) => set.postMessage(m);
  const ownList = (): [string, BrowserFragment, number][] =>
    [...fragments.entries()].map(([id, f]) => [id, f, addedAt.get(id) ?? 0]);
  let adopting: Promise<void> = Promise.resolve();
  // The other open tabs, and the adds this tab waits for them to load.
  const peers = new Set<string>();
  const waiting = new Map<string, { left: Set<string>; done: () => void }>();
  const loadedBy = (from: string, id: string) => {
    const w = waiting.get(id);
    if (w?.left.delete(from) && !w.left.size) w.done();
  };
  /** Until every other open tab has loaded `id` in the shards it runs (or LOADED_MS passed). */
  const othersLoaded = (id: string) =>
    new Promise<void>((resolve) => {
      if (!peers.size) return resolve();
      const timer = setTimeout(finish, LOADED_MS);
      function finish() {
        clearTimeout(timer);
        if (waiting.get(id)?.done === finish) waiting.delete(id);
        resolve();
      }
      waiting.set(id, { left: new Set(peers), done: finish });
    });
  /** Loads a fragment another tab has in the shards this tab runs; settles once loaded. */
  const adopt = (from: string, id: string, copy: Copy): Promise<void> => {
    if (!FRAGMENT_ID.test(id)) return Promise.resolve();
    const tabsWith = foreign.get(id) ?? new Map<string, Copy>();
    foreign.set(id, tabsWith);
    tabsWith.set(from, copy);
    // One at a time, as this tab's own adds come.
    adopting = adopting.then(async () => {
      for (const [shard, w] of [...workers])
        await load(w.worker, w.held, id).catch((err: unknown) =>
          console.error(
            `cellb: fragment ${id} (another tab's) failed in shard ${shard}: ${(err as Error)?.message ?? err}`,
          ),
        );
    });
    return adopting;
  };
  /**
   * Another tab no longer has a fragment: it leaves the shards when no tab has it, and they answer
   * 503 for it when that tab disabled it.
   */
  const release = (from: string, id: string, disabledThere = false) => {
    const tabsWith = foreign.get(id);
    if (!tabsWith?.delete(from)) return;
    if (tabsWith.size) return;
    foreign.delete(id);
    if (!fragments.has(id)) void unloadShards(id, disabledThere).catch(() => {});
  };
  // Whether the other tabs are still open: each holds its presence lock while it is (a tab that
  // reloads, navigates or crashes says no "bye"); getting one means that tab is gone.
  const closing = new AbortController();
  /** A tab that left: no add waits for it, and its fragments leave the shards unless kept. */
  const gone = (tab: string) => {
    peers.delete(tab);
    for (const id of [...waiting.keys()]) loadedBy(tab, id);
    for (const id of [...foreign.keys()]) release(tab, id);
  };
  const meet = (tab: string) => {
    if (peers.has(tab)) return;
    peers.add(tab);
    navigator.locks
      .request(presenceLock(tab), { signal: closing.signal }, () => gone(tab))
      .catch(() => {}); // aborted: this tab closed first
  };
  set.onmessage = (e: MessageEvent) => {
    const m = e.data as SetMessage | undefined;
    if (!m || typeof m.from !== "string" || m.from === me) return;
    if (m.kind === "bye") return gone(m.from);
    meet(m.from);
    if (m.kind === "hello") post({ kind: "have", from: me, to: m.from, list: ownList() });
    else if (m.kind === "have") {
      // An answer to another newcomer is news of that tab's set here too.
      const list = m.list ?? [];
      const loading = Promise.all(
        list.map(([id, fragment, stamp]) =>
          adopt(m.from, id, { fragment, stamp: typeof stamp === "number" ? stamp : 0 }),
        ),
      );
      // A tab's add waits for this one to load it (a newcomer's answers need no reply).
      if (!m.to)
        void loading.then(() =>
          post({ kind: "loaded", from: me, to: m.from, ids: list.map(([id]) => id) }),
        );
    } else if (m.kind === "loaded") {
      if (m.to === me) for (const id of m.ids ?? []) loadedBy(m.from, id);
    } else if (m.kind === "drop") release(m.from, m.id, m.disabled === true);
  };
  // This tab's presence lock, held until it closes, before anyone can know of it.
  let leave!: () => void;
  await new Promise<void>((held) => {
    void navigator.locks.request(presenceLock(me), () => {
      held();
      return new Promise<void>((r) => (leave = r));
    });
  });
  // A page that goes away says so at once; its presence lock tells the others if it cannot.
  const onPageHide = () => post({ kind: "bye", from: me });
  addEventListener("pagehide", onPageHide);
  post({ kind: "hello", from: me });
  await new Promise((r) => setTimeout(r, HELLO_MS));

  const tabs = await joinShardPool({
    name: opts.name,
    label: "the fragment host",
    pool: true,
    shards: opts.shards,
    spawn: opts.spawn,
    serviceWorker: opts.serviceWorker,
    onChange: opts.onChange,
    checkMs: opts.checkMs,
    drainMs: opts.drainMs,
    async start(worker, shard, askShard) {
      ask = askShard;
      const started = await askShard(worker, {
        type: FRAGMENT_SHARD_INIT,
        shard,
        shards: opts.shards,
        pool: opts.name,
        ...(opts.ingress !== undefined ? { ingress: opts.ingress } : {}),
        ...(opts.format ? { format: opts.format } : {}),
        ...(disabledOnly().length ? { disabled: disabledOnly() } : {}),
        ...(opts.routes ? { routes: opts.routes } : {}),
      } satisfies FragmentShardInit);
      if (!started.ok) return started;
      // Every fragment before the router can send it a request.
      const held: Held = new Map();
      workers.set(shard, { worker, held });
      await loadAll(worker, held, shard);
      return { ok: true };
    },
    started(shard) {
      // A fragment added while the shard was starting.
      const w = workers.get(shard);
      if (w) void loadAll(w.worker, w.held, shard);
    },
    stopped(shard) {
      workers.delete(shard);
    },
  });

  // "Remove with data" told by another tab: this tab removes the fragment in the shards it runs
  // (statewalker/cellb.dev#252); the markers that tab left cover shards that start later.
  const removals = new BroadcastChannel(REMOVALS_CHANNEL);
  removals.onmessage = (e: MessageEvent) => {
    const { removed: id, epoch } = (e.data ?? {}) as { removed?: unknown; epoch?: unknown };
    if (typeof id !== "string" || !FRAGMENT_ID.test(id) || typeof epoch !== "number") return;
    // Added here after that removal (a re-add, a reinstall): this copy is newer, kept.
    if ((addedAt.get(id) ?? 0) > epoch) return;
    void removeHere(id, true).catch((err: unknown) =>
      console.error(`cellb: fragment ${id} not removed here: ${(err as Error)?.message ?? err}`),
    );
  };

  const pool: FragmentTabs = {
    ...tabs,
    ids: () => [...states.keys()],
    async add(id, fragment) {
      if (!FRAGMENT_ID.test(id))
        throw new Error(`"${id}" is not a fragment id: lowercase letters, digits, ".", "_", "-"`);
      if (fragments.has(id) || disabled.has(id)) throw new Error(`"${id}" is already on this host`);
      // When this copy was added, in a removal epoch's units: an older removal leaves it (#252).
      addedAt.set(id, Date.now() * 1000 + 999);
      fragments.set(id, fragment);
      // Handed over (statewalker/cellb.dev#261): refused, after it is registered, so a remove
      // that comes meanwhile still finds it.
      const handedOver = await handOverOf(id);
      if (handedOver) {
        if (fragments.get(id) === fragment) fragments.delete(id);
        throw handedOverError(id, handedOver);
      }
      const running = [...workers.values()];
      const results = await Promise.allSettled(running.map((w) => load(w.worker, w.held, id)));
      const failed = results.find((r) => r.status === "rejected");
      if (failed) {
        // All or nothing: the shards that loaded it let it go again.
        fragments.delete(id);
        for (const [i, r] of results.entries()) {
          const w = running[i];
          if (r.status !== "fulfilled" || !w) continue;
          w.held.delete(id);
          await ask(w.worker, { type: FRAGMENT_REMOVE, id }).catch(() => {});
        }
        throw (failed as PromiseRejectedResult).reason;
      }
      // Removed or disabled while it loaded: that wins (the shards let it go already).
      if (fragments.get(id) !== fragment)
        throw new Error(`"${id}" was removed or disabled while it was being added`);
      states.set(id, "enabled");
      await announce();
      // The other tabs' shards load it too, before the add returns: a request may reach them next.
      const loadedThere = othersLoaded(id);
      post({ kind: "have", from: me, list: [[id, fragment, addedAt.get(id) ?? 0]] });
      await loadedThere;
      // With no shard running in this tab yet, a shard that loads it later warns what is unsupported.
      const first = results[0];
      return first?.status === "fulfilled" ? first.value : { unsupported: [], warnings: [] };
    },
    state: (id) => states.get(id),
    async remove(id, { withData = false } = {}) {
      if (!withData) return removeHere(id, false);
      if (!FRAGMENT_ID.test(id))
        throw new Error(`"${id}" is not a fragment id: lowercase letters, digits, ".", "_", "-"`);
      // Every shard, in whichever tab, deletes the data (statewalker/cellb.dev#252): markers first
      // (for shards not running now), then the shards this tab runs, then the other tabs told.
      const epoch = await markRemoval(id, opts.shards);
      await removeHere(id, true);
      removals.postMessage({ removed: id, epoch });
      // The other tabs' shards answer by clearing their markers; one that does not (its tab
      // closing) deletes the data when it next starts.
      const until = Date.now() + (opts.removeWaitMs ?? 10_000);
      while ((await shardsPending(id)) > 0 && Date.now() < until)
        await new Promise((r) => setTimeout(r, 50));
      // Its data is gone: nothing is left to hand over (statewalker/cellb.dev#261).
      await clearHandOver(id);
    },
    async disable(id) {
      const fragment = fragments.get(id);
      if (!fragment) {
        if (disabled.has(id)) return;
        throw new Error(`"${id}" is not on this host`);
      }
      // Unrouted first (503 from the router), then stopped: the shards let it go only once the
      // router took the table, or a request could reach a shard that no longer holds it
      // (statewalker/cellb.dev#362).
      disabled.set(id, fragment);
      states.set(id, "disabled");
      try {
        await announce(undefined, DISABLE_ACK_MS);
      } catch (err) {
        // Not disabled: it still runs, and the router is told so when it next answers.
        if (disabled.get(id) === fragment) {
          disabled.delete(id);
          states.set(id, "enabled");
          if (!closing.signal.aborted) void announce().catch(() => {});
        }
        throw err;
      }
      await unload(id, true);
    },
    async enable(id) {
      const fragment = disabled.get(id);
      if (!fragment) {
        if (fragments.has(id)) return { unsupported: [], warnings: [] };
        throw new Error(`"${id}" is not on this host`);
      }
      disabled.delete(id);
      states.delete(id);
      try {
        return await pool.add(id, fragment);
      } catch (err) {
        disabled.set(id, fragment);
        states.set(id, "disabled");
        await announce().catch(() => {});
        throw err;
      }
    },
    async exportData(id, { handOver } = {}) {
      assertStopped(id, "export");
      const marked = handOver && !(await handOverOf(id));
      if (handOver) await markHandOver(id, handOver);
      try {
        const answer = await inSpareWorker({ type: FRAGMENT_EXPORT, id, shards: opts.shards });
        return answer.files as CellFile[];
      } catch (err) {
        if (marked) await clearHandOver(id); // nothing was handed over
        throw err;
      }
    },
    async importData(id, files, { overwrite = false } = {}) {
      assertStopped(id, "import");
      const handedOver = await handOverOf(id);
      if (handedOver && !overwrite)
        throw new Error(
          `"${id}" was handed over at ${handedOver.at}: pass { overwrite: true } to replace its data`,
        );
      const answer = await inSpareWorker({
        type: FRAGMENT_IMPORT,
        id,
        shards: opts.shards,
        files: [...files],
        overwrite,
      });
      if (handedOver) await clearHandOver(id);
      return answer.written as string[];
    },
    handedOver: (id) => (FRAGMENT_ID.test(id) ? handOverOf(id) : Promise.resolve(undefined)),
    async reactivate(id) {
      if (!FRAGMENT_ID.test(id))
        throw new Error(`"${id}" is not a fragment id: lowercase letters, digits, ".", "_", "-"`);
      await clearHandOver(id);
      return disabled.has(id) ? pool.enable(id) : undefined;
    },
    async close() {
      post({ kind: "bye", from: me });
      removeEventListener("pagehide", onPageHide);
      closing.abort();
      leave();
      set.close();
      removals.close();
      navigator.serviceWorker.removeEventListener("message", onNeedTable);
      await announce(null).catch(() => {});
      await tabs.close();
    },
  };
  return pool;

  /** Refuses to read or write a fragment's pools while any open tab runs it. */
  function assertStopped(id: string, what: string): void {
    if (!FRAGMENT_ID.test(id))
      throw new Error(`"${id}" is not a fragment id: lowercase letters, digits, ".", "_", "-"`);
    if (fragments.has(id) || foreign.has(id))
      throw new Error(`"${id}" is running: disable it in every tab before you ${what} its data`);
  }

  /**
   * Runs one message in a worker of its own (the shard script, started for this only), which opens
   * the fragment's pools while no shard holds them, and is ended afterwards.
   */
  async function inSpareWorker(
    message: FragmentPoolsExport | FragmentPoolsImport,
  ): Promise<Record<string, unknown>> {
    const worker = opts.spawn(-1);
    try {
      const { port1, port2 } = new MessageChannel();
      const answer = await new Promise<Record<string, unknown>>((resolve, reject) => {
        port1.onmessage = (e) => resolve(e.data as Record<string, unknown>);
        worker.onerror = (e) => reject(new Error(`the worker failed: ${e.message}`));
        worker.postMessage(message, [port2]);
      });
      port1.close();
      if (!answer.ok) throw new Error(String(answer.error));
      return answer;
    } finally {
      worker.terminate();
    }
  }

  /** Removes a fragment in this tab and the shards it runs, with their data when `withData`. */
  async function removeHere(id: string, withData: boolean): Promise<void> {
    // Removed with its data, it goes from every tab (#252): no other tab's copy keeps it loaded.
    if (withData) foreign.delete(id);
    if (disabled.delete(id)) {
      states.delete(id);
      await announce();
      // Removed, no longer disabled: the shards this tab runs answer 404 for it again.
      if (!withData)
        for (const w of [...workers.values()])
          if (!w.held.has(id)) await ask(w.worker, { type: FRAGMENT_REMOVE, id }).catch(() => {});
    } else if (fragments.has(id)) {
      // Unrouted first (404 from the router), then stopped.
      states.delete(id);
      await announce();
      await unload(id);
    } else if (!withData) return;
    // Its data: every shard this tab runs deletes the fragment's pools (statewalker-root#261).
    if (withData)
      for (const w of [...workers.values()]) {
        w.held.delete(id);
        const answer = await ask(w.worker, {
          type: FRAGMENT_REMOVE,
          id,
          withData: true,
        } satisfies FragmentShardRemove);
        if (!answer.ok) throw new Error(answer.error);
      }
  }

  /**
   * Stops this tab's copy of a fragment: the other tabs are told, and the shards this tab runs let
   * it go unless another open tab still has it (and answer 503 for it, when `disabledHere`).
   */
  async function unload(id: string, disabledHere = false): Promise<void> {
    if (!fragments.delete(id)) return;
    post({ kind: "drop", from: me, id, ...(disabledHere ? { disabled: true } : {}) });
    if (!foreign.has(id)) return unloadShards(id, disabledHere);
    // Another tab still has it: the shards run its copy (if this tab's was the newer one).
    for (const w of [...workers.values()]) await load(w.worker, w.held, id);
  }

  /** Fragments disabled in this tab that no open tab runs: a shard answers 503 for them. */
  function disabledOnly(): string[] {
    return [...disabled.keys()].filter((id) => !fragments.has(id) && !foreign.has(id));
  }

  /** Stops a fragment in the shards this tab runs; `disabledHere`: they answer 503 for it. */
  async function unloadShards(id: string, disabledHere = false): Promise<void> {
    for (const w of [...workers.values()]) {
      const loading = w.held.get(id)?.loading;
      if (!loading) continue;
      w.held.delete(id);
      // A load still in flight finishes first (the worker takes messages in order anyway).
      if (
        !(await loading.then(
          () => true,
          () => false,
        ))
      )
        continue;
      const answer = await ask(w.worker, {
        type: FRAGMENT_REMOVE,
        id,
        ...(disabledHere ? { disabled: true } : {}),
      } satisfies FragmentShardRemove);
      if (!answer.ok) throw new Error(answer.error);
    }
  }
}
