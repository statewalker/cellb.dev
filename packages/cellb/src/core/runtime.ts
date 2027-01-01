// workerd's own globals (IdentityTransformStream, FixedLengthStream, crypto.DigestStream, Cloudflare)
import type { InvocationEvent, Telemetry } from "../telemetry/tracer.js";
import "./workerd-extensions.js";
import {
  type Container,
  type ContainerEngine,
  type ContainerSpec,
  createContainer,
} from "../container.js";
import {
  type CellDurability,
  type CellStorage,
  type Clock,
  type FormerKey,
  type OpenCellSql,
  systemClock,
  type ValueCodec,
} from "../ports.js";
import { httpEndpoint, postVia, type Send } from "../transport/cells-link.js";
import { v8Codec, v8CodecWith } from "../v8/codec.js";
import { closingAnswer } from "../ws/body-length.js";
import { type RequestSignalFlags, whenClientGone } from "../ws/request-signal.js";
import {
  answerOutcome,
  CellsResponse,
  type CfWebSocket,
  dropWebSocketsOf,
  takeClientPort,
} from "../ws/server.js";
import { withUpgrade } from "../ws/upgrade.js";
import { type RedirectPolicy, receivedRequest, sentResponse } from "../ws/workers-fetch.js";
import { accessOf } from "./access.js";
import { type AlarmEntry, AlarmScheduler } from "./alarms.js";
import { type AsyncRoot, asyncRoot } from "./async-context.js";
import { warnIfAsyncHooks } from "./async-mode.js";
import type { SeedCell } from "./cell-seed.js";
import { LOCAL_CLIENT_IP } from "./client-address.js";
import { inStatelessEvent } from "./critical-sections.js";
import { type WorkerDispatch, workerDispatch } from "./dispatch-exceptions.js";
import { asExecutionContext, type ExecutionContext } from "./durable-object.js";
import { endEvent, eventWaitUntil } from "./event-work.js";
import {
  ctxExports,
  type DurableObjectClass,
  defaultHandler,
  type HostedFacets,
  registerClassWorker,
} from "./handles.js";
import { DurableObjectId, namespaceKey } from "./id.js";
import { inIoContext, newIoContext } from "./io-context.js";
import { DurableObjectNamespace, localEndpoint, type ObjectEndpoint } from "./namespace.js";
import {
  CellOwnedElsewhereError,
  closingWith,
  DurableObjectRoutingError,
  ObjectClosedError,
  ObjectHost,
} from "./object-host.js";
import { type ObjectMoves, RuntimeMoves } from "./object-moves.js";
import { type StoredStubOrigins, storedExports } from "./persistent-stub.js";
import { installRequestBody } from "./request-body.js";
import { chooseStorageFormat, type StorageFormat } from "./storage-format.js";
import {
  type RejectionHandler,
  rejectionScope,
  reportToStderr,
  reportUncaught,
} from "./worker-rejections.js";
import { workerdAlarmIndex, workerdStateStorage } from "./workerd-state.js";

/**
 * How long (ms) an object stays in memory once idle when `hibernateAfterMs` is not given: about
 * workerd's, which evicts an object 10 s after its last event (Cloudflare's own timeout is longer
 * and not documented as a number).
 */
export const DEFAULT_HIBERNATE_AFTER_MS = 10_000;

/** Lets a Node timer not hold the process open (a no-op for other clocks' handles). */
const unrefTimer = (h: unknown): unknown => {
  (h as { unref?: () => void } | undefined)?.unref?.();
  return h;
};

export interface WorkerModule {
  /**
   * An object with handlers (`fetch(req, env, ctx)`), or a class (`export default class extends
   * WorkerEntrypoint`): an instance per request, built with `(ctx, env)`, whose `fetch(req)`
   * answers. A class matches through its `prototype`, so `default.fetch` stays readable.
   */
  default: {
    fetch?(req: Request, env: any, ctx: ExecutionContext): Response | Promise<Response>;
    prototype?: { fetch?(req: Request): Response | Promise<Response> };
  };
  [exportName: string]: unknown;
}

export interface CellRuntimeOptions {
  /**
   * A promise the Worker's code leaves rejected (Node: the Worker shares the host's process).
   * It is the Worker's, as on workerd and celld: it reaches this handler, not the process's
   * `unhandledRejection` listeners. Default: one line on stderr, outside the Worker's console.
   */
  onUnhandledRejection?: RejectionHandler;
  /**
   * The Worker's listener exceptions (core/dispatch-exceptions.ts): its compatibility flags'
   * policy, and its global scope, where `unhandledrejection` is dispatched and which its bundle's
   * global `addEventListener` reaches. Default: one of the runtime's own (`report`).
   */
  dispatch?: WorkerDispatch;
  /** The Worker's module namespace (what wrangler/celld bundle as main module). */
  worker: WorkerModule;
  /**
   * The exports `ctx.exports` holds, when `worker` also holds classes of the services the host
   * runs beside the Worker (KV's, D1's, Queues', cron's and the Workflows engine's objects, which
   * workerd serve runs as services of their own): the Worker's own module. Default `worker`.
   */
  exportedModule?: WorkerModule;
  /**
   * The other Workers whose stubs this one can store, and the name they reach it by. Without it,
   * only stubs of its own exports can be stored.
   */
  storedStubOrigins?: StoredStubOrigins;
  /**
   * `ctx.exports.<Class>` of each `WorkflowEntrypoint` class a Workflow is declared of, by class
   * name: a binding of that Workflow, as workerd gives it (no other Workflow class is there).
   */
  workflowExports?: Record<string, unknown>;
  /**
   * The Worker's compatibility flags its Fetchers follow redirects under (`ctx.exports`, its
   * Durable Objects' stubs and facets): workerd's `fetch_redirect_error` and
   * `strip_authorization_on_cross_origin_redirect` (`redirectPolicyOf`). Default: the latter.
   */
  redirects?: RedirectPolicy;
  /**
   * Durable Object bindings (wrangler `durable_objects.bindings`), by env name: the exported class, and the storage name its objects are kept and
   * addressed under (cell keys `<storage>/<id>`, namespace key, alarms), the class name by
   * default. A renamed class keeps the storage name it was created with (statewalker/cellb.dev#182).
   */
  durableObjects?: Record<
    string,
    {
      className: string;
      storageName?: string;
      /**
       * Reached only through `ctx.exports.<Class>` (a migrated class with no binding, as on
       * workerd): the namespace is not put in `env`; the binding name only routes calls.
       */
      exportsOnly?: boolean;
      /**
       * `ctx.props` of every object of the namespace, as workerd gives an actor class's
       * (a Workflows engine's instances: the Workflow they run).
       */
      props?: unknown;
      /** The objects' `env`, when not the Worker's (a service of its own, as workerd's engines). */
      env?: Record<string, unknown>;
      /**
       * The objects' Worker's `enhanced_error_serialization`, when not this one's (a bundled
       * service of workerd's own, dated 2026-01-01: legacy, as a Workflows engine's instances).
       */
      enhancedErrors?: boolean;
      /**
       * Its objects' `waitUntil()` work goes on from their storage when they start again (a
       * Workflows engine's instances): a move does not wait for it.
       */
      resumes?: boolean;
      /**
       * Kept as `workerd serve` keeps a bundled service's actors (kv.js, queues.js): in workerd's
       * format whatever the runtime's, under `<state dir>/<dir>/<id>.sqlite`, ids derived from
       * `uniqueKey`, and each alarm also in workerd's index `<dir>/metadata.sqlite` (`_cf_ALARM`).
       */
      workerdState?: {
        dir: string;
        uniqueKey: string;
        /** Storage names its objects had before (their files move in on first open). */
        formerStorages?: readonly string[];
      };
    }
  >;
  /**
   * Containers (wrangler `containers`): objects of a class in `images` get `ctx.container`, a
   * container of that image on `engine` (one per cell, kept across the object's instances,
   * destroyed after its inactivity timeout or by `close()`).
   */
  containers?: { engine: ContainerEngine; images: Record<string, ContainerSpec> };
  /** Plain vars / other bindings merged into env. */
  vars?: Record<string, unknown>;
  openSql: OpenCellSql;
  /** Durability, backup and ownership of the cells; closed by `close()`, after the runtime. */
  storage?: CellStorage;
  codec?: ValueCodec;
  /**
   * Placement: return a `send` when the cell lives elsewhere (another shard
   * worker, tab or peer); `undefined` means "host it here". Default: all local.
   */
  route?: (cellKey: string, id: DurableObjectId) => Send | undefined;
  /** How often to re-read a shared alarm wake index (durability.wakes), in ms. Default 30 s. */
  wakePollMs?: number;
  /** Every object of this runtime is a facet of an outer cell (an isolate's runtime). */
  facets?: boolean;
  /**
   * The `ctx.id` an object sees, when it is not the id that addresses it (a facet given an `id`
   * by `ctx.facets.get`): its storage, cell key and alarms stay the addressing id's.
   */
  ctxIdOf?: (cellKey: string) => DurableObjectId | undefined;
  /**
   * The `ctx.props` an object sees, when not its namespace's (a facet whose class handle carried
   * props: an isolate's runtime takes them from the host).
   */
  ctxPropsOf?: (cellKey: string) => unknown;
  /**
   * Runs the facets an object starts from classes of another realm (an isolate's runtime: the
   * host's realm), by this runtime's cell keys.
   */
  facetsElsewhere?: HostedFacets;
  /** The Worker script's name (wrangler `name`): object ids derive from it, as on celld. */
  scriptName?: string;
  /**
   * Traces and logs of the Worker's and its objects' invocations, exported as workerd exports
   * them over OTLP (`telemetry/`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `WORKERD_OTEL`). Off when unset.
   */
  telemetry?: Telemetry;
  /** Namespace keys overriding the script-scoped default, per class (celld's fleet-wide ones). */
  namespaceKeys?: Record<string, string>;
  /** Keys that namespaces had before (`OpenCellSql.namespace`), per class. */
  formerKeys?: Record<string, FormerKey>;
  /**
   * Routing between nodes (celld's peer routing): when this node cannot own a cell
   * (`CellOwnedElsewhereError`), the call goes to the owner's node over an internal link
   * (`cellsHttpHandler` on the far side). `ownerOf` reads the cell's lease holder.
   */
  peers?: {
    ownerOf(cellKey: string): Promise<string | undefined>;
    link(owner: string): Send;
    /**
     * Talks to an owner directly, for owners that do not speak cellsHttpHandler (a celld node,
     * reached through celld's peer tunnel). Takes precedence over `link` when it returns one.
     */
    endpoint?(
      owner: string,
      cellKey: string,
      name: string | undefined,
    ): Promise<ObjectEndpoint | undefined>;
  };
  /**
   * With `peers`: how long a node keeps calling a cell's owner directly after the last call that
   * reached it (default 60 s); a stale-owner answer or an unreachable owner drops it sooner.
   */
  routeTtlMs?: number;
  /**
   * Hibernate objects idle this long (ms), as workerd evicts idle objects: the instance is
   * dropped (its in-memory state goes), storage, alarms and hibernatable WebSockets stay, and the
   * next event constructs the class again. Swept every max(1 s, half of it), so an object goes
   * after between this and 1.5 times this. Default `DEFAULT_HIBERNATE_AFTER_MS` (10 s, workerd's
   * idle timeout); `false` keeps every object in memory until `close()`. An object with an event
   * in flight, a response body still streaming or a standard (`accept()`ed) WebSocket stays.
   */
  hibernateAfterMs?: number | false;
  /**
   * Close the SQLite database of a hibernated object idle this long (ms); the next event reopens
   * it. Swept with `hibernateAfterMs`, so it needs hibernation on. Off by default: the database must
   * come back, so use local SQLite that persists (a directory, an OPFS pool) or storage that
   * restores the cell (a log or a backup).
   */
  closeDatabaseAfterMs?: number;
  /**
   * On `close()`, how long (ms) events still running and `waitUntil` work may take to finish
   * before the databases close under them (they then fail with ObjectClosedError). Default 2000.
   */
  closeGraceMs?: number;
  /** SQLite extensions loaded into every cell database (celld's `sqlite_vec` flag). */
  sqlExtensions?: string[];
  /**
   * Fills a cell before its object's first construction: an import from another runtime, such
   * as `cloudflareImport()` (statewalker/cellb.dev#325). Called each time a cell opens.
   */
  seedCell?: SeedCell;
  /** `delete_all_preserves_alarm`: storage.deleteAll() keeps the alarm (default: deletes it). */
  deleteAllPreservesAlarm?: boolean;
  /**
   * An incoming request's `signal`, as workerd's compatibility flags make it (ws/request-signal.ts):
   * `enabled` (`enable_request_signal`, default true) keeps the request's own signal in it, which
   * a front-end aborts when the client goes away; `passthrough` (`request_signal_passthrough`,
   * default false) lets subrequests made with the request take it. Either way it also aborts
   * when the runtime closes. The same flags make the signal of a request its Durable Objects and
   * its entrypoints receive through a Fetcher (core/closing-signal.ts's `calledWith`).
   */
  requestSignal?: RequestSignalFlags;
  /**
   * workerd's `experimental` compatibility flag, as far as `ctx.storage.sql` goes: false hides
   * `sql.ingest()`, which workerd declares only under it. Default true (a runtime built by hand
   * keeps it; a wrangler project follows its flags).
   */
  sqlExperimental?: boolean;
  /**
   * workerd's `enhanced_error_serialization` (on from compatibility date 2026-04-21): how errors
   * cross JS RPC from this Worker and how its storage writes them (core/error-serialization.ts).
   * Default false (V8's own error encoding); a wrangler project follows its settings.
   */
  enhancedErrors?: boolean;
  /**
   * workerd's `bind_asynclocalstorage_snapshot_to_request` (on from compatibility date
   * 2025-06-16): a function `AsyncLocalStorage.snapshot()`, `bind()` or an `AsyncResource` binds
   * in one of this Worker's events runs in that event's I/O context alone (core/io-context.ts).
   * Default false; a wrangler project follows its date and flags.
   */
  bindAsyncLocalStorageSnapshot?: boolean;
  /**
   * Whose storage format the objects follow: `celld` or `workerd`. It decides their internal
   * tables (object-tables.ts) and their ids (workerd's `uniqueKey` as namespace key), and must
   * match the storage's (`celldBucket` or `workerdBucket`). Default: the storage's, else the one
   * the data `openSql` holds is in (`storedData`; celld's is deprecated, and kept with a warning
   * through `log`), else `CELLB_STORAGE_FORMAT`, else workerd's (core/storage-format.ts).
   */
  format?: StorageFormat;
  /**
   * The host's diagnostics (a storage kept in celld's deprecated format, workerd's warning about a
   * Worker without a `fetch()` handler); default `console.warn`.
   */
  log?: (message: string) => void;
  /** Timers of the runtime (backups); injectable for tests. */
  clock?: Clock;
}

export interface CellRuntime {
  /** Ingress: a (Request) ⇒ Response handler — exactly what webrun-http-browser / node:http mount. */
  fetch(req: Request): Promise<Response>;
  readonly env: Record<string, unknown>;
  /** The Worker's `ctx.exports` (also `exports` of `cloudflare:workers`). */
  readonly exports: Record<string, unknown>;
  /**
   * Runs Worker code the host dispatches itself (a cron trigger's `scheduled()`, a call through a
   * service binding into its entrypoints) as the Worker's event: in an I/O context of its own, a
   * promise it leaves rejected going to `onUnhandledRejection`, not to the process.
   */
  runEvent<R>(fn: () => R): R;
  /**
   * Runs a Worker event the host dispatches itself (a cron's `scheduled()`, a queue batch) as a
   * traced invocation when the runtime has telemetry; else as `runEvent`.
   */
  runTracedEvent<R>(event: InvocationEvent, fn: () => Promise<R>): Promise<R>;
  /** Drops live instances (simulates eviction / hibernation); storage survives if openSql persists it. */
  evictAll(): void;
  /** Settles all waitUntil() promises. */
  drain(): Promise<void>;
  /**
   * Keeps `p` running in the background until `drain()` (what `waitUntil` of
   * `cloudflare:workers` does: on Cloudflare it extends the current event).
   */
  waitUntil(p: Promise<unknown>): void;
  /**
   * Durable Object binding → storage name: the class name, or the name a renamed class was
   * created with (cell keys and the namespace key used by idFromName derive from it).
   */
  readonly durableObjectBindings: Readonly<Record<string, string>>;
  /**
   * A binding's namespace whose stubs reach this node's cells only: a cell another node owns
   * fails with CellOwnedElsewhereError instead of being routed there. What a node serves calls
   * forwarded to it through (a peer server): celld answers such a call where it owns the cell, or
   * tells the caller to re-resolve, and never forwards it again.
   */
  localNamespace(binding: string): DurableObjectNamespace | undefined;
  /**
   * WebSocket ingress: runs the Worker's fetch with an Upgrade request; on a 101
   * with `webSocket`, returns the client end's MessagePort (to be transferred to
   * the real client, e.g. a page's CellsWebSocket).
   */
  connectWebSocket(
    url: string,
    protocols?: string[],
    headers?: HeadersInit,
  ): Promise<{ port: MessagePort; protocol?: string }>;
  /** Backs up every live cell that changed since its last successful save. */
  backupNow(): Promise<void>;
  /**
   * Hibernates every object idle for at least `idleMs` (default: `hibernateAfterMs`, or 0
   * when hibernation is off):
   * instances are dropped, storage and hibernatable WebSockets stay. Returns how many slept.
   * Hibernated objects idle for `closeDatabaseAfterMs` also close their database.
   */
  hibernateIdle(idleMs?: number): number;
  /** Replaces one object's instance with a fresh one on the same storage (facet abort). */
  restartObject(cellKey: string): void;
  /**
   * Closes one object: its instance goes and its database closes (with its facets'), as for a
   * facet of loaded code that is aborted (#500) or deleted. Its next event opens it again.
   * Answers once the database is closed.
   */
  closeObject(cellKey: string): Promise<void>;
  /**
   * Opens one object on this node, as its first event would, without running any of its
   * methods: its constructor runs, after the cell's seed (`seedCell`). Fails as an event would
   * (CellOwnedElsewhereError when another node owns the cell).
   */
  openObject(binding: string, id: DurableObjectId): Promise<void>;
  /**
   * Moves chosen objects to and from another running runtime (core/object-moves.ts): for objects
   * in workerd's layout, on a store of this runtime's own (a data directory).
   */
  readonly moves: ObjectMoves;
  /** Final backup of changed cells, then stops timers, closes every database and the storage. */
  close(): Promise<void>;
}

/** Creates the runtime that holds Durable Object cells: their SQLite databases, gates, alarms and backups. */
export function createCellRuntime(opts: CellRuntimeOptions): CellRuntime {
  warnIfAsyncHooks(); // once per process, on Node 22 without AsyncContextFrame
  installRequestBody(); // Firefox: `request.body` for the Worker code (and for the retry below)
  const storage = opts.storage ?? {};
  const { backup, ownership } = storage;
  // The objects' format: as asked, else the storage's own, else what the store holds already,
  // else the environment's default.
  const format = chooseStorageFormat(
    opts.format ?? storage.format,
    () => opts.openSql.storedData?.(opts.scriptName ?? "worker"),
    opts.log,
  );
  const durability: CellDurability = storage.durability ?? { committed: () => Promise.resolve() };
  // V8 serialization: storage values in celld's (and workerd's) format.
  const codec = opts.codec ?? v8Codec;
  const hosts = new Map<string, ObjectHost>();
  // A retired host's close() hands its cell lease back (own.json → released) with a
  // compare-and-swap. The cell's next host claims it with one too, and must not start before
  // that release lands: the two would race on the record, the claim could lose, and the cell
  // would be refused as "owned by another node" (statewalker/statewalker-root#51).
  const releasing = new Map<string, Promise<void>>();
  // Retired hosts' facets in isolates, letting their databases go: the cell's next host starts
  // its facets after (statewalker/cellb.dev#646).
  const facetsGoing = new Map<string, Promise<unknown>>();
  const retire = (cellKey: string, h = hosts.get(cellKey)) => {
    if (!h) return;
    if (hosts.get(cellKey) === h) hosts.delete(cellKey);
    const prior = releasing.get(cellKey);
    const done: Promise<void> = Promise.all([prior, h.close()]).then(() => {
      if (releasing.get(cellKey) === done) releasing.delete(cellKey);
    });
    releasing.set(cellKey, done);
    const gone: Promise<unknown> = Promise.all([facetsGoing.get(cellKey), h.facetsGone]).then(
      () => {
        if (facetsGoing.get(cellKey) === gone) facetsGoing.delete(cellKey);
      },
    );
    facetsGoing.set(cellKey, gone);
  };
  // Under ownership a cell's container lives with the cell's lease on this node: once the lease
  // is lost (fenced: the node paused or was cut off, and another node may own the cell now) or
  // given back, the container goes, and the next owner starts its own (statewalker/cellb.dev#225).
  // Without ownership it stays across the object's instances, as below.
  const dropContainer = (key: string) => {
    const c = containers.get(key);
    if (!c) return;
    containers.delete(key);
    void c.destroy().catch(() => {});
  };
  const acquireAfterRelease = ownership
    ? async (key: string) => {
        await releasing.get(key);
        const lease = await ownership.tryAcquire(key);
        if (!lease) return lease;
        lease.lost.addEventListener("abort", () => dropContainer(key), { once: true });
        return {
          ...lease,
          release: async () => {
            dropContainer(key); // before the cell is given back: never two containers for it
            await lease.release();
          },
        };
      }
    : undefined;
  const background = new Set<Promise<unknown>>();
  // Events start in the context the runtime was made in, not their caller's (Cloudflare).
  // …and in a scope that keeps the Worker's unhandled rejections its own (Node).
  const dispatch = opts.dispatch ?? workerDispatch({ name: opts.scriptName ?? "worker" });
  const rejections = rejectionScope(
    opts.onUnhandledRejection ?? reportToStderr(opts.scriptName ?? "worker"),
    dispatch,
  );
  const root = asyncRoot();
  const eventsRoot: AsyncRoot = (fn) => root(() => rejections(fn));
  // A stateless event (a fetch, a cron's, a queue batch) runs in an I/O context of its own.
  const bindsAsyncLocalStorage = opts.bindAsyncLocalStorageSnapshot === true;
  const inOwnIoContext = <R>(fn: () => R): R =>
    inIoContext(newIoContext({ actor: false, bindsAsyncLocalStorage }), fn);
  const waitUntil = (p: Promise<unknown>) => {
    const t = p.catch(() => {}).finally(() => background.delete(t));
    background.add(t);
    // …and the stateless event it is called in waits for it before its work is torn down
    // (core/event-work.ts), as workerd's waitUntil() adds to the current IoContext.
    eventWaitUntil(p);
  };
  const env: Record<string, unknown> = { ...opts.vars };
  const bindingClasses: Record<string, string> = {};
  const enhancedErrors = !!opts.enhancedErrors;
  // An event the host dispatches itself, and each call through `ctx.exports` or a service
  // binding into the Worker's entrypoints: a request of its own, as on workerd (#597).
  const runEvent = <R>(fn: () => R): R => inOwnIoContext(() => rejections(fn));
  const exportsObj = ctxExports(
    opts.exportedModule ?? opts.worker,
    env,
    opts.workflowExports,
    opts.redirects,
    enhancedErrors,
    opts.requestSignal,
    runEvent,
  );
  // Storage values: V8 serialization; ctx.exports stubs are stored too (workerd).
  // Storage name → class name, for persistent stubs stored before a class was renamed.
  const classOfStorage = new Map<string, string>();
  const classOf = (storage: string) => classOfStorage.get(storage) ?? storage;
  const storageCodec =
    opts.codec ??
    v8CodecWith(storedExports(exportsObj, classOf, opts.storedStubOrigins), enhancedErrors);
  // A namespace of another Worker's mode (a bundled service) writes its values in that mode.
  let otherCodec: typeof storageCodec | undefined;
  const codecFor = (enhanced: boolean) => {
    if (enhanced === enhancedErrors || opts.codec) return storageCodec;
    otherCodec ??= v8CodecWith(
      storedExports(exportsObj, classOf, opts.storedStubOrigins),
      enhanced,
    );
    return otherCodec;
  };
  const clock = opts.clock ?? systemClock;
  registerClassWorker({
    exports: exportsObj,
    classOf,
    codec: storageCodec,
    asyncRoot: eventsRoot,
    bindsAsyncLocalStorage,
    enhancedErrors,
    redirects: opts.redirects,
    requestSignal: opts.requestSignal,
    sqlExtensions: opts.sqlExtensions,
    deleteAllPreservesAlarm: opts.deleteAllPreservesAlarm,
    sqlExperimental: opts.sqlExperimental,
  });
  // Hosts by class name: the alarm scheduler wakes objects that nobody is calling.
  const hostsByClass = new Map<string, (id: DurableObjectId) => ObjectHost>();
  // workerd's layout (a store that places namespaces): each namespace keeps its alarms in its
  // own metadata.sqlite, as workerd serve does, and CellB keeps no index of its own.
  const placed = new Set<string>();
  const placing = opts.openSql.namespace ? opts.openSql : undefined;
  const alarms = new AlarmScheduler({
    clock,
    openIndex: () => opts.openSql("__cellb/alarms"),
    ...(placing
      ? {
          openNamespaceIndex: (storage: string) =>
            placed.has(storage) ? placing.openNamespaceMetadata?.(storage) : undefined,
          namespaces: () => placed,
          indexExists: () => opts.openSql.has?.("__cellb/alarms") ?? true,
        }
      : {}),
    fire: (e) => fireAlarm(e),
  });
  /** The `waitUntil()` work of each object under way, which a move of the object waits for. */
  const work = new Map<string, Set<Promise<unknown>>>();
  const objectWork = (cellKey: string, p: Promise<unknown>) => {
    const own = work.get(cellKey) ?? new Set();
    work.set(cellKey, own);
    const t = p
      .catch(() => {})
      // One more turn: what it wrote last, outside any event, commits in it.
      .then(() => new Promise((r) => setTimeout(r, 0)))
      .finally(() => {
        own.delete(t);
        if (!own.size && work.get(cellKey) === own) work.delete(cellKey);
      });
    own.add(t);
  };
  /**
   * How many `waitUntil()` promises of each object are not settled: it stays in memory until they
   * are, as on workerd. Dropped before, a Workflow's engine would run a step again that still runs.
   */
  const waitedFor = new Map<string, number>();
  const keepInMemory = (cellKey: string, p: Promise<unknown>) => {
    waitedFor.set(cellKey, (waitedFor.get(cellKey) ?? 0) + 1);
    const settled = () => {
      const left = (waitedFor.get(cellKey) ?? 1) - 1;
      if (left) waitedFor.set(cellKey, left);
      else waitedFor.delete(cellKey);
      // idle from now on
      const h = hosts.get(cellKey);
      if (h) h.lastActive = clock.now();
    };
    p.then(settled, settled);
  };
  /** The storage names of the namespaces whose objects' work goes on from storage (`resumes`). */
  const resuming = new Set<string>();
  /** The keys of the namespaces in workerd's layout, by storage name. */
  const uniqueKeys = new Map<string, string>();
  const moves = new RuntimeMoves({
    openSql: opts.openSql,
    refusal: () =>
      opts.facets
        ? "it runs facets of another runtime's objects"
        : opts.storage
          ? "its objects are kept in a storage that several nodes may share"
          : opts.route
            ? "several workers share its objects (shards)"
            : opts.openSql.objectFiles
              ? format === "workerd"
                ? undefined
                : "they are in celld's storage format, and only workerd's can move"
              : "its store (memory, or a log's) gives no files of single objects",
    storageOf: (binding) => bindingClasses[binding],
    uniqueKeyOf: (storage) => uniqueKeys.get(storage),
    idle: (key) => !work.has(key) && (hosts.get(key)?.idle ?? true),
    settled: async (key) => {
      await Promise.all([hosts.get(key)?.settled(), ...(work.get(key) ?? [])]);
    },
    shutdown: (key) => hosts.get(key)?.shutdown(),
    async close(key) {
      const h = hosts.get(key);
      // The clients of its WebSockets hear of it, and connect where the object goes.
      if (h && !h.broken)
        for (const ws of h.state.getWebSockets()) {
          try {
            ws.close(1012, "the object is being moved");
          } catch {} // closed already
        }
      dropContainer(key);
      retire(key);
      await releasing.get(key);
      await facetsGoing.get(key);
    },
    alarmName: (key) => alarms.nameOf(key) ?? wakeNames.get(key),
    setAlarm: (cellKey, at, name) => {
      const slash = cellKey.lastIndexOf("/");
      alarms.set(
        {
          cellKey,
          className: cellKey.slice(0, slash),
          idHex: cellKey.slice(slash + 1),
          ...(name === undefined ? {} : { name }),
        },
        at,
      );
    },
    resume(cellKey, name) {
      const slash = cellKey.lastIndexOf("/");
      const storage = cellKey.slice(0, slash);
      if (!resuming.has(storage)) return;
      const id = new DurableObjectId(cellKey.slice(slash + 1), name);
      // A failure leaves its stored alarm, which wakes it later.
      void hostsByClass
        .get(storage)?.(id)
        .deliver((obj) => obj.alarm?.())
        .catch(() => {});
    },
    now: () => clock.now(),
  });
  // One alarm() at a time per object (as on Cloudflare): a re-armed alarm that comes due
  // while the previous handler still runs waits for it.
  const alarmRuns = new Map<string, Promise<void>>();
  /** Names that wake hints carried, by cell key. */
  const wakeNames = new Map<string, string>();
  const ownedRetries = new Map<string, number>();
  function fireAlarm(e: AlarmEntry): Promise<void> {
    const prev = alarmRuns.get(e.cellKey) ?? Promise.resolve();
    const next = prev.then(() => fireAlarmNow(e));
    alarmRuns.set(e.cellKey, next);
    void next.finally(() => {
      if (alarmRuns.get(e.cellKey) === next) alarmRuns.delete(e.cellKey);
    });
    return next;
  }
  /**
   * celld's alarm lifecycle, in the cell's own storage (so it survives restarts and moves
   * between nodes, celld included): the row stays while its handler runs (getAlarm() reads
   * null meanwhile); success deletes it, failure reschedules it with backoff and counts the
   * failure in the row (`retry`, `counted_retry`) — alarmInfo.retryCount is that count.
   */
  async function fireAlarmNow(e: AlarmEntry): Promise<void> {
    const hostFor = hostsByClass.get(e.className);
    if (!hostFor || moves.blocks(e.cellKey)) return;
    // The name a wake hint carried (workerd's index), for ctx.id.name of an object woken by id.
    const host = hostFor(new DurableObjectId(e.idHex, e.name ?? wakeNames.get(e.cellKey)));
    try {
      await host.deliver(async (obj, state) => {
        // A wake (local timer, or an entry of the shared wake index) is a hint: the stored
        // alarm decides. Gone → nothing to do; moved later → wait for that time.
        const row = state.storage.alarmRowSync();
        if (!row) return;
        if (row.at > clock.now()) {
          alarms.set(e, row.at);
          return;
        }
        state.storage.beginAlarm(row);
        let ok = true;
        try {
          if (typeof obj.alarm === "function")
            await host.traced({ type: "alarm", scheduledTime: row.at }, undefined, () =>
              obj.alarm({
                retryCount: row.retry,
                isRetry: row.retry > 0,
                scheduledTime: row.at, // alarmInfo.scheduledTime, as in workerd
              }),
            );
        } catch {
          ok = false;
        }
        state.storage.finishAlarm(row, ok, clock.now());
      });
      ownedRetries.delete(e.cellKey);
    } catch (err) {
      // Owned by another node (celld or cellb): its owner fires the alarm.
      if (isOwnedElsewhere(err)) {
        retire(e.cellKey);
        // A live owner fires it. A stopped one's lease expires within its TTL: look again a
        // few times before leaving it to the next poll of the wake index.
        const n = (ownedRetries.get(e.cellKey) ?? 0) + 1;
        if (n <= 15) {
          ownedRetries.set(e.cellKey, n);
          alarms.set(e, clock.now() + 2_000);
        } else ownedRetries.delete(e.cellKey);
      }
      // Any other failure (broken object, storage error): the row is unchanged; it fires again
      // when the object is next opened or the index is polled.
    }
  }

  // ctx.container: one container per cell, kept here (not on the object), so an object's next
  // instance (after hibernation or a reset) gets the same running container, as on celld.
  const containers = new Map<string, Container>();
  const containerOf = (className: string, cellKey: string, id: DurableObjectId) => {
    const image = opts.containers?.images[className];
    if (!image || !opts.containers) return undefined;
    const engine = opts.containers.engine;
    return () => {
      let c = containers.get(cellKey);
      if (!c) {
        const self: Container = createContainer(engine, image, {
          label: id.name ?? id.toString(),
          redirects: opts.redirects,
          // a closing runtime starts no container: close() would not destroy it; nor does one
          // whose cell's lease has gone (an event still running on the old instance), which
          // nothing would destroy either while the next owner runs its own
          refuse: () =>
            closed
              ? "the runtime is closing"
              : containers.get(cellKey) !== self
                ? "this node no longer holds the cell"
                : undefined,
        });
        c = self;
        containers.set(cellKey, c);
      }
      return c;
    };
  };

  /** An object closed before the call reached it: the call did not run, and may go elsewhere. */
  const notStartedClosed = (e: unknown) =>
    (e as { name?: string })?.name === "ObjectClosedError" &&
    (e as { notStarted?: boolean }).notStarted === true;
  const localNamespaces = new Map<string, DurableObjectNamespace>();
  /** Cells last reached on another node, and how: the next call goes there directly. */
  const routes = new Map<string, { ep: ObjectEndpoint; until: number }>();
  const ROUTE_TTL_MS = opts.routeTtlMs ?? 60_000;
  for (const [
    binding,
    {
      className,
      storageName,
      exportsOnly,
      props,
      env: ownEnv,
      workerdState,
      enhancedErrors: ownEnhanced,
      resumes,
    },
  ] of Object.entries(opts.durableObjects ?? {})) {
    const nsEnhanced = ownEnhanced ?? enhancedErrors;
    // Where the class's objects are kept and how they are addressed: a renamed class keeps the
    // name it was created with. The exported class and ctx.exports keep the class's own name.
    const storage =
      storageName ?? (workerdState ? workerdStateStorage(workerdState.dir) : className);
    const objectFormat = workerdState ? "workerd" : format;
    const alarmIndex = workerdState
      ? workerdAlarmIndex(() => opts.openSql(`${storage}/metadata`))
      : undefined;
    classOfStorage.set(storage, className);
    const cls = opts.worker[className] as DurableObjectClass | undefined;
    if (typeof cls !== "function")
      throw new Error(`Durable Object class "${className}" is not exported by the worker`);
    const hostFor = (id: DurableObjectId): ObjectHost => {
      const cellKey = `${storage}/${id.toString()}`;
      // Once close() has closed the cells, none opens again: its storage is closed or handed to
      // the next runtime. Until then (the grace period), work in flight still reaches objects.
      if (cellsClosed) throw new ObjectClosedError(cellKey, { notStarted: true });
      moves.check(cellKey); // closed here while it moves, or since it moved
      let h = hosts.get(cellKey);
      if (!h || h.broken) {
        if (h) retire(cellKey, h);
        h = new ObjectHost({
          cellKey,
          id: opts.ctxIdOf?.(cellKey) ?? id,
          facetsElsewhere: opts.facetsElsewhere,
          facetsReady: facetsGoing.get(cellKey),
          cls,
          env: ownEnv ?? env,
          props: opts.ctxPropsOf?.(cellKey) ?? props,
          openSql: opts.openSql,
          durability,
          codec: codecFor(nsEnhanced),
          waitUntil: (p) => {
            keepInMemory(cellKey, p);
            if (!resumes) objectWork(cellKey, p);
            waitUntil(p);
          },
          backup,
          onAlarmChange: (at) => {
            // A store without workerd's layout: the bundled service's index kept here.
            if (!placed.has(storage)) alarmIndex?.(id, at);
            alarms.set(
              {
                cellKey,
                className: storage,
                idHex: id.toString(),
                ...(id.name === undefined ? {} : { name: id.name }),
              },
              at,
            );
          },
          isolatedFacet: (facet) => opts.openSql.isolatedFacet?.(facet, moves.received(cellKey)),
          exports: exportsObj,
          exportName: className,
          classOf,
          facet: opts.facets,
          asyncRoot: eventsRoot,
          bindsAsyncLocalStorage,
          enhancedErrors: nsEnhanced,
          telemetry: opts.telemetry && {
            telemetry: opts.telemetry,
            service: opts.scriptName ?? "worker",
            entrypoint: className,
          },
          acquire: acquireAfterRelease,
          sqlExtensions: opts.sqlExtensions,
          deleteAllPreservesAlarm: opts.deleteAllPreservesAlarm,
          sqlExperimental: opts.sqlExperimental,
          format: objectFormat,
          container: containerOf(className, cellKey, id),
          seed: opts.seedCell?.({ className, binding, id, cellKey }),
          now: () => clock.now(),
          redirects: opts.redirects,
          requestSignal: opts.requestSignal,
        });
        hosts.set(cellKey, h);
      }
      return h;
    };
    hostsByClass.set(storage, hostFor);
    if (resumes) resuming.add(storage);
    const nsKey =
      workerdState?.uniqueKey ??
      opts.namespaceKeys?.[storage] ??
      namespaceKey(opts.scriptName ?? "worker", storage, format);
    // workerd's layout: the namespace's directory, before any of its cells opens (objects in
    // workerd's format only: celld's keep celld's names).
    if (placing && objectFormat === "workerd" && !placed.has(storage)) {
      // A node of workerd's cluster keeps its objects as `workerd serve --cluster-addr` does,
      // in `<data>/do/<uniqueKey>/`; workerd's bundled services keep their own directories.
      const objectsDir = opts.storage?.objectsDirectory;
      const cluster = !workerdState && objectsDir !== undefined;
      const own = placing.namespace?.(storage, nsKey, {
        dir: workerdState?.dir ?? (cluster ? `${objectsDir}/${nsKey}` : undefined),
        formerStorages: workerdState?.formerStorages,
        formerKey: opts.formerKeys?.[storage],
        ...(cluster ? { cluster } : {}),
        ...(workerdState ? { service: true } : {}),
      });
      // Its alarms in its own metadata.sqlite, kept by the alarm scheduler.
      if (own) {
        placed.add(storage);
        uniqueKeys.set(storage, nsKey);
      }
    }
    const endpointOf = (id: DurableObjectId): (() => ObjectEndpoint) => {
      const remote = opts.route?.(`${storage}/${id.toString()}`, id);
      if (remote) return () => httpEndpoint(postVia(remote), codec, binding, storage, id);
      const cellKey = `${storage}/${id.toString()}`;
      // A cell not open yet waits for room in its store before its first event (OPFS pool).
      const ready = () => (hosts.has(cellKey) ? undefined : opts.openSql.room?.(cellKey));
      const local = localEndpoint(() => hostFor(id), ready, nsEnhanced);
      const peers = opts.peers;
      if (!peers) return local;
      // Local first; a cell owned by another node is reached through that node.
      /** The owner's endpoint; undefined when no node owns the cell now (it can be taken here). */
      const viaOwner = async (): Promise<ObjectEndpoint | undefined> => {
        const owner = await peers.ownerOf(cellKey);
        if (!owner) return undefined;
        let direct: ObjectEndpoint | undefined;
        let link: Send;
        try {
          direct = await peers.endpoint?.(owner, cellKey, id.name);
          if (direct) return direct;
          link = peers.link(owner);
        } catch (e) {
          // The record names an owner without a live node record: it left, or its lease ran
          // out, since the lookup. Nobody to reach; the cell may be claimed here.
          if (e instanceof DurableObjectRoutingError && e.ownerGone) return undefined;
          // The owner is named but cannot be reached (its process died, its lease still live):
          // celld's answer for the same case. The cell moves once the owner's lease expires.
          if (e instanceof DurableObjectRoutingError) throw e;
          throw new DurableObjectRoutingError(cellKey, { cause: e });
        }
        return httpEndpoint(postVia(link), codec, binding, storage, id);
      };
      // The host reports a failed open as a broken object; the cause tells why.
      const elsewhere = (e: unknown): boolean => {
        for (
          let x = e as { name?: string; cause?: unknown } | undefined, i = 0;
          x && i < 5;
          x = x.cause as never, i++
        )
          if (x.name === "CellOwnedElsewhereError") return true;
        return false;
      };
      // Drop the host whose open found the cell owned elsewhere, but only that one: by now the
      // map may hold a newer host another request opened, with events of its own queued.
      const retireBroken = () => {
        const h = hosts.get(cellKey);
        if (h?.broken) retire(cellKey, h);
      };
      /**
       * Runs an event here, or on the cell's owner. Each failed attempt was refused before the
       * event ran (the local claim lost, or the owner answered that it no longer owns the cell),
       * so it is safe to try again: locally when no node owns the cell any more, as celld
       * claims a cell whose owner's lease ran out, or on the owner the bucket names now.
       */
      const attempts = 6;
      const run = async <T>(
        first: () => ObjectEndpoint,
        go: (ep: ObjectEndpoint) => Promise<T>,
      ) => {
        // A cell another node owned on the last call goes straight to that node: trying the
        // local claim first opened (and deleted) a database per routed call.
        // A cell this node holds open (taken by an alarm, say, since the route was learned) is
        // served here, and the route is stale.
        const open = hosts.get(cellKey);
        if (open && !open.broken) routes.delete(cellKey);
        const known = routes.get(cellKey);
        let viaRoute = !!known && known.until > clock.now();
        let ep = viaRoute ? known!.ep : first();
        for (let i = 1; ; i++) {
          try {
            const result = await go(ep);
            // A route in use stays: it expires only once calls stop reaching the owner through it.
            if (viaRoute && known) known.until = clock.now() + ROUTE_TTL_MS;
            return result;
          } catch (e) {
            if (viaRoute) {
              viaRoute = false;
              // The owner moved or left (stale-owner), or cannot be reached: forget the route and
              // take the usual way, a local claim first. An error of the object's own stands.
              if (
                !elsewhere(e) &&
                !(e instanceof DurableObjectRoutingError) &&
                !notStartedClosed(e)
              )
                throw e;
              routes.delete(cellKey);
              ep = first();
              continue;
            }
            if (!elsewhere(e)) throw e;
            // Neither claimed here nor reached on an owner: celld's answer for a cell it cannot
            // route (the owner is gone and its cells are not yet free, say).
            if (i >= attempts) throw new DurableObjectRoutingError(cellKey, { cause: e });
            retireBroken();
            // The owner may be releasing the cell this moment (a node leaving the fleet).
            if (i > 1) await new Promise((r) => setTimeout(r, 25 * 2 ** i));
            const owner = await viaOwner();
            if (owner) routes.set(cellKey, { ep: owner, until: clock.now() + ROUTE_TTL_MS });
            else routes.delete(cellKey);
            ep = owner ?? local();
          }
        }
      };
      return () => {
        // Made on first use: making it opens the cell, which a call routed elsewhere never needs.
        let made: ObjectEndpoint | undefined;
        const l = () => {
          made ??= local();
          return made;
        };
        return {
          get local() {
            return l().local; // not copied: reading it opens the cell
          },
          get ready() {
            return l().ready;
          },
          fetch: (req: Request) => {
            const spare = req.body ? req.clone() : req;
            let used = false;
            return run(l, (ep) => {
              const r = used ? spare.clone() : req;
              used = true;
              return ep.fetch(r);
            });
          },
          call: (method: string, args: unknown[]) => run(l, (ep) => ep.call(method, args)),
        };
      };
    };
    const namespace = new DurableObjectNamespace(nsKey, endpointOf, opts.redirects);
    if (!exportsOnly) env[binding] = namespace;
    bindingClasses[binding] = storage;
    localNamespaces.set(
      binding,
      new DurableObjectNamespace(nsKey, (id) => {
        const cellKey = `${storage}/${id.toString()}`;
        return localEndpoint(
          () => hostFor(id),
          () => (hosts.has(cellKey) ? undefined : opts.openSql.room?.(cellKey)),
          nsEnhanced,
        );
      }),
    );
    // ctx.exports.<Class> of a class with a namespace is also that namespace, as in workerd
    // (`ctx.exports.MyActor.getByName("a")`); it stays usable as a facet class handle.
    const ns = namespace;
    const exported = exportsObj[className] as Record<string, unknown> | undefined;
    if (exported && !("getByName" in exported))
      for (const [m, d] of Object.entries(
        Object.getOwnPropertyDescriptors(DurableObjectNamespace.prototype),
      ))
        if (m !== "constructor" && typeof d.value === "function") exported[m] = d.value.bind(ns);
  }

  // Each placed namespace's metadata.sqlite opens now, its alarms armed, as workerd serve opens
  // them at start; a store that must make room for them first (an OPFS pool) says so, and they
  // open once it has. Its cells wait for that room too (`room`) before their first event.
  const metadataRoom = placed.size ? opts.openSql.metadataRoom?.() : undefined;
  if (!metadataRoom) alarms.restore();
  else {
    const restore = () => {
      if (!closed) alarms.restore();
    };
    void metadataRoom.then(restore, restore);
  }
  // Alarms published by any node in a shared wake index (celld's): this node fires them too.
  // An entry is only a hint: firing opens the cell and runs alarm() only if its stored alarm
  // is still due at that time.
  // The index is read at start and then every `wakePollMs` (default 30 s), so alarms of cells
  // whose owner went away are picked up — celld's waker does the same.
  const wakes = storage.durability?.wakes;
  let wakeTimer: unknown;
  let wakesStopped = false;
  if (wakes) {
    const known = new Set(Object.values(bindingClasses));
    const poll = async () => {
      try {
        for (const w of await wakes.call(storage.durability, [...known])) {
          if (!known.has(w.className) || alarmRuns.has(w.cellKey)) continue;
          if (w.name !== undefined) wakeNames.set(w.cellKey, w.name);
          alarms.set(
            { cellKey: w.cellKey, className: w.className, idHex: w.cellKey.split("/")[1] },
            w.at,
          );
        }
      } catch {
        // the index is unavailable for now: next poll
      }
      if (!wakesStopped) wakeTimer = clock.setTimeout(() => void poll(), opts.wakePollMs ?? 30_000);
    };
    void poll();
  }
  // Idle sweep for hibernation (on by default, as on workerd). Its timer does not keep a Node
  // process alive: a runtime nobody closes does not hold the process open for it.
  const hibernateAfterMs =
    opts.hibernateAfterMs === undefined ? DEFAULT_HIBERNATE_AFTER_MS : opts.hibernateAfterMs;
  let hibernationTimer: unknown;
  if (hibernateAfterMs !== false) {
    const every = Math.max(1_000, hibernateAfterMs / 2);
    const sweep = () => {
      runtime.hibernateIdle();
      hibernationTimer = unrefTimer(clock.setTimeout(sweep, every));
    };
    hibernationTimer = unrefTimer(clock.setTimeout(sweep, every));
  }
  const backupAll = (reason: "interval" | "manual" | "close") =>
    Promise.all([...hosts.values()].map((h) => h.backupIfDirty(reason, clock.now()))).then(
      () => {},
    );
  let timer: unknown;
  let closed = false;
  /** Set by close() after its grace period: no cell opens or takes an event any more. */
  let cellsClosed = false;
  /** Aborts when close() starts: the signal of the Worker's requests in flight. */
  const closing = new AbortController();
  /** Whether workerd's warning about a Worker without a fetch() handler went (once per isolate). */
  let warnedNoFetch = false;
  const schedule = () => {
    if (!backup || closed) return;
    timer = clock.setTimeout(() => {
      void backupAll("interval").finally(schedule);
    }, backup.intervalMs ?? 30_000);
  };
  schedule();

  const runtime: CellRuntime = {
    env,
    exports: exportsObj,
    durableObjectBindings: bindingClasses,
    localNamespace: (binding: string) => localNamespaces.get(binding),
    backupNow: () => backupAll("manual"),
    async connectWebSocket(url, protocols = [], headers) {
      const h = new Headers(headers);
      h.set("Upgrade", "websocket");
      if (protocols.length) h.set("Sec-WebSocket-Protocol", protocols.join(", "));
      const httpUrl = url.replace(/^ws(s?):/, "http$1:");
      const res = (await this.fetch(
        withUpgrade(
          new Request(httpUrl, { headers: h }),
          "websocket",
          protocols.length ? { "Sec-WebSocket-Protocol": protocols.join(", ") } : undefined,
        ),
      )) as Response & {
        webSocket?: CfWebSocket | null;
      };
      if (res.status !== 101 || !res.webSocket)
        throw new Error(`WebSocket upgrade refused: HTTP ${res.status}`);
      return {
        port: takeClientPort(res.webSocket),
        protocol: res.headers.get("Sec-WebSocket-Protocol") ?? undefined,
      };
    },
    restartObject(cellKey: string) {
      hosts.get(cellKey)?.restart();
    },
    async closeObject(cellKey: string) {
      retire(cellKey);
      await releasing.get(cellKey);
    },
    async openObject(binding: string, id: DurableObjectId) {
      // Hosts are kept by storage name: a renamed class's objects stay under its old name.
      const bound = opts.durableObjects?.[binding];
      const hostFor = bound ? hostsByClass.get(bound.storageName ?? bound.className) : undefined;
      if (!hostFor) throw new Error(`no Durable Object binding named "${binding}"`);
      await hostFor(id).deliver(() => undefined);
    },
    hibernateIdle(idleMs = hibernateAfterMs === false ? 0 : hibernateAfterMs) {
      const now = clock.now();
      let n = 0;
      const closeMs = opts.closeDatabaseAfterMs;
      for (const h of hosts.values()) {
        const idle = now - h.lastActive;
        if (idle >= idleMs && !waitedFor.has(h.cellKey) && h.hibernate()) n++;
        if (closeMs !== undefined && idle >= closeMs) h.closeDatabase();
      }
      return n;
    },
    async close() {
      if (hibernationTimer !== undefined) clock.clearTimeout(hibernationTimer);
      closed = true;
      wakesStopped = true;
      if (wakeTimer !== undefined) clock.clearTimeout(wakeTimer);
      alarms.stop();
      clock.clearTimeout(timer);
      timer = undefined;
      // Events in flight (a conversation's last writes, say) and waitUntil work finish first,
      // within the grace period: their writes are then in the final backups too.
      const grace = opts.closeGraceMs ?? 2_000;
      // Requests in flight, the Worker's and its objects', see their signal abort.
      closing.abort(new Error("the runtime is closing"));
      for (const h of hosts.values()) h.shutdown();
      // Work in flight may start more (a queue's delivery calls the consumer, which writes to
      // another object): wait until nothing runs, nor started while waiting, or the grace ends.
      const end = Date.now() + grace;
      for (let left = grace; left > 0; left = end - Date.now()) {
        const cells = hosts.size;
        let t: ReturnType<typeof setTimeout> | undefined;
        const idle = await Promise.race([
          Promise.all([...[...hosts.values()].map((h) => h.settled()), ...[...background]]).then(
            () => true,
          ),
          new Promise<false>((r) => (t = setTimeout(() => r(false), left))),
        ]);
        clearTimeout(t);
        if (!idle) break;
        // One more turn: what finished may have queued more work.
        await new Promise((r) => setTimeout(r, 0));
        if (
          hosts.size === cells &&
          background.size === 0 &&
          [...hosts.values()].every((h) => h.idle)
        )
          break;
      }
      cellsClosed = true;
      // The WebSockets the Worker's code made end, whatever state their close handshake is in
      // (a half-open one whose object never replies, say): their clients see the connection
      // drop, as workerd closes its connections when it shuts down, and nothing holds on to
      // their ports (statewalker/cellb.dev#579).
      dropWebSocketsOf(dispatch);
      // A node stop destroys its containers (celld does the same): after the grace period, as
      // work in flight may still use them; none starts once closing began.
      const containersDestroyed = Promise.allSettled(
        [...containers.values()].map((c) => c.destroy()),
      );
      containers.clear();
      await backupAll("close");
      // The releases reach the store before it closes.
      for (const key of [...hosts.keys()]) retire(key);
      await Promise.all([...releasing.values()]);
      moves.close();
      alarms.close(); // every database of the runtime is closed now
      await containersDestroyed;
      await storage.close?.();
    },
    async fetch(req) {
      const handler = defaultHandler(opts.worker.default, "fetch");
      if (!handler) {
        // workerd serve: a warning (once per isolate, `logWarningOnce`), then an exception
        // (global-scope.c++), logged, and answered with the bare 500 that closes the connection.
        if (!warnedNoFetch) {
          warnedNoFetch = true;
          (opts.log ?? console.warn)(
            "Received a FetchEvent but we lack a handler for FetchEvents. Did you remember to export a fetch() function?",
          );
        }
        const missing = new Error("Handler does not export a fetch() function.");
        missing.stack = `Error: ${missing.message}`;
        reportUncaught(opts.scriptName ?? "worker", missing);
        return closingAnswer(
          sentResponse(
            new CellsResponse(new TextEncoder().encode("Internal Server Error"), { status: 500 }),
          ),
        );
      }
      // A closed runtime serves nothing: its cells are closed, or another runtime's now.
      if (closed)
        return sentResponse(new CellsResponse("cellb: the runtime is closed", { status: 503 }));
      // The event's own I/O context. When its client goes away before its answer is complete,
      // whatever `enable_request_signal` says, the request is no longer waited for (what its
      // handler does after that is nobody's), and its work is torn down once its waitUntil()
      // work is done (core/event-work.ts), as workerd drops the request and drains its
      // IoContext (io/worker-entrypoint.c++; statewalker/cellb.dev#547).
      const io = newIoContext({ actor: false, bindsAsyncLocalStorage });
      let gone = false;
      let leave: ((left: typeof LEFT) => void) | undefined;
      whenClientGone(req, (abort) => {
        gone = true;
        // The signal's listeners run in the event, as workerd aborts it with a task of the
        // IoContext: the waitUntil() work they add is waited for, their timers are the event's.
        inIoContext(io, abort);
        endEvent(io);
        leave?.(LEFT);
      });
      const access = accessOf(req); // before `req` becomes the Worker's own
      // Its signal aborts when the runtime closes: a long poll or an SSE stream ends then; and,
      // with workerd's `enable_request_signal`, when the request's own signal does (a front-end's,
      // when the client goes away). Without `request_signal_passthrough`, subrequests made with
      // it do not take it. Worker code reads its headers as workerd decodes their bytes
      // (statewalker/cellb.dev#530), and cannot change them, as an incoming request's on workerd
      // (statewalker/cellb.dev#274).
      req = receivedRequest(
        closingWith(req, closing.signal, {
          own: opts.requestSignal?.enabled ?? true,
          ignoreForSubrequests: !(opts.requestSignal?.passthrough ?? false),
        }),
      );
      let passThrough = false;
      const ctx = asExecutionContext({
        waitUntil,
        passThroughOnException() {
          passThrough = true;
        },
        exports: exportsObj,
        access,
      }) as ExecutionContext;
      // workerd serve's ingress: an inbound request has a `cf` object describing its peer
      // (listen/mod.rs's peer_cf_blob), the client's socket address and nothing of the edge's.
      // A server sets it (`withClientAddress`); a request handed to the runtime with none names
      // no peer, and the local host stands for it.
      if ((req as { cf?: unknown }).cf === undefined)
        Object.defineProperty(req, "cf", {
          value: { clientIp: LOCAL_CLIENT_IP },
          enumerable: true,
        });
      try {
        const call = async () => {
          // A browser marks the event so that a promise of an object it settles waits for the
          // object's input lock, as from any request (statewalker/cellb.dev#339).
          const answer = inIoContext(io, () =>
            rejections(() => inStatelessEvent(() => handler(req, env, ctx))),
          );
          const r = await new Promise<unknown>((resolve, reject) => {
            leave = resolve;
            if (gone) resolve(LEFT);
            Promise.resolve(answer).then(resolve, reject);
          });
          // Nobody waits for the answer of a client gone: none is sent, nor its failure told.
          if (r === LEFT) return leftAnswer();
          // A non-Response fails the request, as on workerd (its log says why), and so does
          // `Response.error()` (global-scope.c++).
          if (!(r instanceof Response))
            throw new TypeError(
              "Incorrect type for Promise: the Promise did not resolve to 'Response'.",
            );
          if (r.type === "error")
            throw new TypeError(
              "Return value from serve handler must not be an error response (like Response.error())",
            );
          // What the host sends: the UTF-8 of the text Worker code set, and workerd's reason
          // phrase where it set none (`404 Not Found`), as workerd sends it.
          return sentResponse(r);
        };
        return opts.telemetry
          ? await opts.telemetry.invocation(
              { service: opts.scriptName ?? "worker", event: { type: "fetch", request: req } },
              call,
              // A WebSocket answer: the request lasts as long as the session it started.
              (r, root) => (leftAnswers.has(r) ? undefined : answerOutcome(r, root, io)),
            )
          : await call();
      } catch (e) {
        if (gone) return leftAnswer();
        // workerd serve: the error is logged and the client gets a bare 500 (no content type),
        // its connection closed after it; after passThroughOnException(), with no origin to pass
        // the request to, an empty one.
        reportUncaught(opts.scriptName ?? "worker", e);
        if (passThrough) return sentResponse(new Response(null, { status: 500 }));
        return closingAnswer(
          sentResponse(
            new CellsResponse(new TextEncoder().encode("Internal Server Error"), { status: 500 }),
          ),
        );
      }
    },
    runEvent,
    runTracedEvent: (event, fn) =>
      opts.telemetry
        ? opts.telemetry.invocation({ service: opts.scriptName ?? "worker", event }, () =>
            inOwnIoContext(() => rejections(() => inStatelessEvent(fn))),
          )
        : inOwnIoContext(() => rejections(() => inStatelessEvent(fn))),
    evictAll() {
      for (const key of [...hosts.keys()]) retire(key);
    },
    async drain() {
      while (background.size) await Promise.all([...background]);
    },
    waitUntil,
    moves,
  };
  return runtime;
}

/** What a request's handler gives once its client went away: nobody's answer (`leftAnswer`). */
const LEFT: unique symbol = Symbol("the client went away");

/** The answers no client is left to take (a bare 500, never sent: its connection is gone). */
const leftAnswers = new WeakSet<Response>();
const leftAnswer = (): Response => {
  const res = new CellsResponse(null, { status: 500 });
  leftAnswers.add(res);
  return res;
};

/** The error (or its cause chain) says another node owns the cell. */
export function isOwnedElsewhere(e: unknown): boolean {
  for (
    let x = e as { name?: string; cause?: unknown } | undefined, i = 0;
    x && i < 5;
    x = x.cause as never, i++
  )
    if (x.name === "CellOwnedElsewhereError") return true;
  return false;
}
