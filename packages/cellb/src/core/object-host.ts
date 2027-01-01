import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { Container } from "../container.js";
import type {
  BackupInfo,
  CellBackup,
  CellDurability,
  Lease,
  OpenCellSql,
  SyncSqlDriver,
  ValueCodec,
} from "../ports.js";
import type { Attributes } from "../telemetry/otlp.js";
import type { InvocationEvent, SpanContext, Telemetry } from "../telemetry/tracer.js";
import { carryBodyLength } from "../ws/body-length.js";
import type { RequestSignalFlags } from "../ws/request-signal.js";
import { whenSessionEnds } from "../ws/server.js";
import { type RedirectPolicy, receivedRequest, WorkersResponse } from "../ws/workers-fetch.js";
import type { AsyncRoot } from "./async-context.js";
import { type CellSeed, type CellSeedState, IMPORT_TABLE, type SeedFn } from "./cell-seed.js";
import { CELLD_SCHEMA, LOG_SEQ_READ, LOG_SEQ_WRITE, LOG_TABLE, scopeOf } from "./celld-schema.js";
import { calledRequest } from "./closing-signal.js";
import { inObjectEvent } from "./critical-sections.js";
import { InputGate, OutputGate } from "./gates.js";
import {
  asyncStub,
  type ClassHandle,
  type ClassWorker,
  cross,
  crossedError,
  type DurableObjectClass,
  type HostedFacets,
  type IsolatedClass,
  isClassHandle,
} from "./handles.js";
import { type DurableObjectId, DurableObjectId as DurableObjectIdClass } from "./id.js";
import { type IoContext, inIoContext, newIoContext, setIoContextOf } from "./io-context.js";
import { type ObjectTables, objectTables, type StorageFormat } from "./object-tables.js";
import { persistentStub, RESTORE, restoreVia, runRestore } from "./persistent-stub.js";
import { SqlStorage } from "./sql-storage.js";
import { DurableObjectState } from "./state.js";
import { DurableObjectStorage, runAsObject, SyncKvStorage, setObjectIdOf } from "./storage.js";
import { facetKeySegment } from "./workerd-layout.js";

export { type ClosingOptions, calledRequest, calledWith, closingWith } from "./closing-signal.js";

/** The object's host was closed for good: its storage and events fail with this. */
export class ObjectClosedError extends Error {
  override name = "ObjectClosedError";
  /**
   * The event never started: the object was closed before it was delivered. Only such a call may
   * be sent to another node; one that ran may have written, and running it again would apply it
   * twice.
   */
  readonly notStarted: boolean;
  constructor(cellKey: string, opts?: { notStarted?: boolean }) {
    super(`Durable Object ${cellKey} was closed (its runtime shut down, or it moved or was reset)`);
    this.notStarted = opts?.notStarted ?? false;
  }
}

export class BrokenObjectError extends Error {
  /**
   * The object's own code broke it (its blockConcurrencyWhile() callback or its constructor
   * threw, it called ctx.abort()): a caller's stub gets that error itself, as on workerd.
   */
  readonly byCode: boolean;
  /** As workerd marks the error of an object that was reset (jsg's `addAdditionalInfo`). */
  readonly durableObjectReset = true;
  constructor(
    cause: unknown,
    reason = "its storage failed to commit durably",
    opts?: { byCode?: boolean },
  ) {
    const detail = cause instanceof Error ? `: ${cause.message}` : "";
    super(`Durable Object reset because ${reason}${detail}`, { cause });
    this.name = "BrokenObjectError";
    this.byCode = opts?.byCode ?? false;
  }
}

/**
 * How an object broke. Its own code resets it (`blockConcurrencyWhile`: the callback threw,
 * `constructor`, `abort`), and so does a commit that failed (`storage`), as workerd's `broken.`
 * exceptions do; `open`: opening it failed (its lease, its restore), which the runtime routes.
 */
type BreakKind = "open" | "blockConcurrencyWhile" | "constructor" | "abort" | "storage";

const BROKEN_BECAUSE: Record<BreakKind, string> = {
  open: "its initialization failed",
  blockConcurrencyWhile: "its initialization failed",
  constructor: "its constructor threw",
  abort: "its code called abort()",
  storage: "its storage failed to commit durably",
};

/**
 * One live instance of one Durable Object: its SQLite, gates and dispatcher.
 * Everything that reaches the object (fetch, RPC, later alarms/WebSockets)
 * goes through `deliver()`.
 */
export class ObjectHost {
  readonly cellKey: string;
  readonly #gate = new InputGate();
  readonly #out = new OutputGate();
  /** The open database; `#driver` follows it, so it can be closed while idle and reopened. */
  #db!: SyncSqlDriver;
  readonly #driver: SyncSqlDriver = new Proxy({} as SyncSqlDriver, {
    get: (_t, k) => {
      // Closed for good (its runtime or shard shut down): code still running in the object
      // learns why, instead of SQLite's "DB has been closed".
      if (this.#closed && k !== "close")
        return () => {
          throw new ObjectClosedError(this.cellKey);
        };
      const v = (this.#db as unknown as Record<PropertyKey, unknown>)[k];
      return typeof v === "function" ? v.bind(this.#db) : v;
    },
  });
  readonly #sql: SqlStorage;
  #instance: any;
  readonly #backup?: CellBackup;
  #backedUpSeq = 0;
  #saving: Promise<void> | undefined;
  readonly state: DurableObjectState;
  #seq = 0;
  broken = false;
  #brokenCause: unknown;
  #brokenBy: BreakKind = "open";
  #reset = false;
  /** The events running now, each by its caller's reject: a reset fails them at once. */
  readonly #running = new Set<(e: unknown) => void>();
  /** What reset a facet's instances, in order: the stubs that reached one keep failing so. */
  readonly #resetCauses: unknown[] = [];
  /** A facet's own code reset it (its `ctx.facets` forgets it, so a new stub starts it again). */
  onReset?: () => void;

  /** How many times a facet's own code reset it: its instance since then is the next one. */
  get resets(): number {
    return this.#resetCauses.length;
  }

  /** What reset a facet's instance that came after `n` resets. */
  resetCause(n: number): unknown {
    return this.#resetCauses[n];
  }

  /**
   * Reset, as workerd resets an object (its `broken.` exceptions): its own code broke it, or a
   * commit failed. Unlike an object whose open failed, it is not reached again through a stub
   * whose call reached it (namespace.ts's localEndpoint).
   */
  get reset(): boolean {
    return this.#reset;
  }

  /**
   * The object broke: its events fail with why (queued ones too), and the runtime builds the
   * next instance for the next stub (a facet's next event does, workerd's `monitorOnBroken`
   * erasing it). Its own code stops it as workerd's IoContext abort does: every event in flight
   * fails at once, whatever it does next. The first cause stays.
   */
  #breakOn(e: unknown, by: BreakKind = "open"): void {
    if (this.broken) return;
    this.broken = true;
    this.#brokenCause = e;
    this.#brokenBy = by;
    this.#reset = by !== "open";
    if (by === "open" || by === "storage") return;
    const failed = this.#initFailed();
    for (const fail of [...this.#running]) fail(failed);
    for (const run of this.#queue.splice(0)) run();
    if (this.#opts.facet) {
      // workerd erases a broken facet (monitorOnBroken): its host serves the next instance
      this.#resetCauses.push(e);
      this.broken = false;
      this.#reset = false;
      this.#brokenCause = undefined;
      this.#instance = undefined;
      this.#hibernated = true;
      this.onReset?.();
    }
  }

  #initFailed(): BrokenObjectError {
    const by = this.#brokenBy;
    return new BrokenObjectError(this.#brokenCause, BROKEN_BECAUSE[by], {
      byCode: by !== "open" && by !== "storage",
    });
  }

  constructor(opts: {
    cellKey: string;
    id: DurableObjectId;
    cls: DurableObjectClass;
    env: unknown;
    openSql: OpenCellSql;
    durability: CellDurability;
    codec: ValueCodec;
    waitUntil: (p: Promise<unknown>) => void;
    backup?: CellBackup;
    /** The stored alarm changed (null = cleared). */
    onAlarmChange?: (at: number | null) => void;
    /** Facet `cellKey` is about to start in an isolate; what it throws fails the start. */
    isolatedFacet?: (cellKey: string) => void;
    /** `ctx.exports` (loopback handles of the Worker's exports). */
    exports?: Record<string, unknown>;
    /**
     * The object's class name in `ctx.exports`, where it is a Durable Object namespace: its
     * persistent stubs (`ctx.restore()`) are stored by it. Not for facets.
     */
    exportName?: string;
    /** Maps a storage name to its class's current name in `ctx.exports` (renamed classes). */
    classOf?: (storage: string) => string;
    /** `ctx.props`: a facet's, from its class handle's `{ props }`; else its namespace's. */
    props?: unknown;
    /**
     * Runs the facets this object (and its facets) start from classes of another realm: an
     * isolate's runtime gets the host's (handles.ts's HostedFacets, by this realm's keys).
     */
    facetsElsewhere?: HostedFacets;
    /** SQLite extensions to load into every cell database (e.g. "sqlite_vec"). */
    sqlExtensions?: string[];
    /** storage.deleteAll() keeps the alarm (`delete_all_preserves_alarm`). */
    deleteAllPreservesAlarm?: boolean;
    /** false: `sql.ingest()` is absent, as workerd's without the `experimental` flag. */
    sqlExperimental?: boolean;
    /** Whose layout the object's internal tables follow (default celld's). */
    format?: StorageFormat;
    /** The cell's container (ctx.container), for objects of a `containers` class. */
    container?: () => Container;
    /**
     * Ownership: acquire the cell's lease before restoring it. No lease → the cell is owned
     * elsewhere (the host refuses events). The lease epoch fences the cell's log segments;
     * losing the lease breaks the host so it stops serving.
     */
    /** Owner epoch when no lease is taken (facets inherit their root's). */
    epoch?: number;
    /**
     * Settles once the isolates of the object's previous host (it was reset) let its facets'
     * databases go: this one's facets start after it.
     */
    facetsReady?: Promise<unknown>;
    /** A facet: on open its rows move to this run's scope, as celld does. */
    facet?: boolean;
    acquire?: Lease["tryAcquire"];
    /**
     * Fills the cell before the object's first construction (an import from another runtime,
     * statewalker/cellb.dev#325). Not for facets.
     */
    seed?: SeedFn;
    /** The async context events start in (`asyncRoot()`): not the caller's, as on Cloudflare. */
    asyncRoot?: AsyncRoot;
    /**
     * The Worker's `bind_asynclocalstorage_snapshot_to_request` (CellRuntimeOptions): what its
     * code binds in one instance's events runs in that instance alone.
     */
    bindsAsyncLocalStorage?: boolean;
    /**
     * The Worker's `enhanced_error_serialization` (error-serialization.ts): how the values and
     * errors its JS RPC methods return and throw cross to their callers, and how its storage
     * writes errors.
     */
    enhancedErrors?: boolean;
    /** Traces the object's events, as workerd's OTLP export does (`telemetry/`). */
    telemetry?: { telemetry: Telemetry; service: string; entrypoint: string };
    /** The runtime's clock, which times idleness for hibernation (default: Date.now). */
    now?: () => number;
    /** The Worker's compatibility flags its facets' `fetch` follows redirects under. */
    redirects?: RedirectPolicy;
    /**
     * The Worker's `enable_request_signal` and `request_signal_passthrough`: the signal of a
     * request the object receives (`calledWith`).
     */
    requestSignal?: RequestSignalFlags;
  }) {
    this.#now = opts.now ?? Date.now;
    this.lastActive = this.#now();
    this.#backup = opts.backup;
    this.cellKey = opts.cellKey;
    this.#epoch = opts.epoch;
    this.#opts = opts;
    if (opts.telemetry) this.#telemetry = { ...opts.telemetry, id: opts.id.toString() };
    this.#open = () => {
      this.#db = opts.openSql(opts.cellKey);
      // Storage that takes no pages: the driver need not record them (statewalker/cellb.dev#194).
      this.#db.recordPages?.(!!opts.durability.capturePages);
      for (const ext of opts.sqlExtensions ?? []) this.#db.loadExtension(ext);
    };
    this.#open();
    this.#sql = new SqlStorage(
      this.#driver,
      (changes) => {
        if (changes && this.#epoch !== undefined) changes.epoch = this.#epoch;
        // Page-level logs (LTX): the changed pages straight from the page hook when the driver
        // has one; the image only on demand (a generation's first snapshot, or no hook).
        const d = this.#driver;
        const seq = ++this.#seq;
        const pages = opts.durability.capturePages ? d.takeDirtyPages() : undefined;
        // Storage that takes no pages (an OPFS pool, a backup, a changeset log): drop what the
        // driver's page hook recorded, or it keeps a copy of every page the cell ever wrote
        // (statewalker/cellb.dev#184).
        if (!opts.durability.capturePages) d.discardDirtyPages?.();
        const snap = () => d.pageImage?.() ?? d.image?.();
        // The log runs later, after the next event may have opened its transaction, and an
        // image cannot be taken inside one (VACUUM INTO). When the log will surely need it
        // (no page hook) or likely does (this host's first commit), take it now.
        const image = opts.durability.capturePages
          ? !pages || seq === 1
            ? snap()
            : snap
          : undefined;
        const durable = opts.durability.committed(this.cellKey, {
          seq,
          changes,
          image,
          pages,
          epoch: this.#epoch,
        });
        const wake = this.#wakeAfterCommit();
        return this.#out.track(wake ? durable.then(wake) : durable);
      },
      { capture: !!opts.durability.captureChanges },
    );
    // The object's tables as celld (rows under the cell's scope "Class:idhex") or workerd lays
    // them out, so its database reads the same in that runtime.
    this.#tables = objectTables(opts.format ?? "celld", scopeOf(opts.cellKey));
    // `opts` as they are now: a facet's next class may be another Worker's (`#replace`).
    const codec: ValueCodec = {
      encode: (v) => opts.codec.encode(v),
      decode: (bytes) => opts.codec.decode(bytes),
      get enhancedErrors() {
        return opts.codec.enhancedErrors;
      },
    };
    const kv = new SyncKvStorage(this.#sql, codec, this.#tables);
    if (!opts.facet) kv.actorName = opts.id.name;
    this.#kv = kv;
    const storage = new DurableObjectStorage(this.#sql, kv, this.#gate, () => this.#barrier());
    if (opts.onAlarmChange) storage.onAlarmChange = opts.onAlarmChange;
    // workerd refuses setAlarm() to a class without an alarm() handler (its constructor too).
    storage.hasAlarmHandler = () =>
      typeof (this.#instance ?? opts.cls.prototype)?.alarm === "function";
    const state = new DurableObjectState(
      opts.id,
      storage,
      this.#gate,
      (p) => {
        opts.waitUntil(p); // throws on what is no promise
        this.#waitFor(p);
      },
      (e) => this.#breakOn(e, "blockConcurrencyWhile"),
    );
    this.state = state;
    setObjectIdOf(storage, state.id.toString());
    state.attachDispatcher((fn) => this.deliver(fn));
    // ctx.abort(reason) (workerd's actor-state.c++, celld): the object resets with the reason, a
    // string, as an Error's message ("broken.outputGateBroken; jsg.Error: <reason>"): every event
    // in flight or queued fails with it, and so do the stubs that reached this instance; a new
    // stub reaches a fresh instance on the same database. The code stops here: workerd ends its
    // execution, CellB throws. Writes the event already made still commit (workerd's Workflows
    // engine syncs its delete before it aborts).
    (state as unknown as { abort(reason?: unknown): never }).abort = (reason?: unknown): never => {
      const e = new Error(
        reason === undefined
          ? "Application called abort() to reset Durable Object."
          : String(reason),
      );
      this.#breakOn(e, "abort");
      throw e;
    };
    /** What the state and storage have from the class's Worker. */
    const ofWorker = () => {
      storage.deleteAllPreservesAlarm = !!opts.deleteAllPreservesAlarm;
      // workerd declares `ingest` only under the `experimental` flag (api/sql.h).
      if (opts.sqlExperimental === false)
        Object.defineProperty(this.#sql, "ingest", { value: undefined, configurable: true });
      else Reflect.deleteProperty(this.#sql, "ingest");
      state.exports = opts.exports ?? {};
    };
    ofWorker();
    // ctx.restore(params): a persistent stub of the target [restore](params) returns. An object
    // reachable through ctx.exports by class and id gets a storable one, which runs [restore]
    // through its namespace; a facet's runs it on this host and cannot be stored.
    state.restore = async (params: unknown) => {
      const instance = this.#instance as Record<symbol, unknown> | undefined;
      if (instance && typeof instance[RESTORE] !== "function") runRestore(instance, params);
      const exportsObj = opts.exports ?? {};
      const name = opts.facet ? undefined : opts.exportName;
      const ns = name ? (exportsObj[name] as { get?: unknown } | undefined) : undefined;
      if (name && typeof ns?.get === "function") {
        // Stored under the class's storage name (the cell key's first segment), which a rename
        // keeps; the runtime maps it back to the class's current name.
        const ref = {
          name: opts.cellKey.split("/")[0],
          id: opts.id.toString(),
          params,
          of: exportsObj,
        };
        return persistentStub(
          () => restoreVia(exportsObj, ref, opts.classOf, this.enhancedErrors),
          ref,
        );
      }
      return persistentStub(
        () =>
          this.deliver((obj) => runRestore(obj, params)).then((t) =>
            cross(t, undefined, undefined, this.enhancedErrors),
          ),
        undefined,
      );
    };
    state.props = opts.props;
    if (opts.container && !opts.facet) state.container = opts.container();
    // workerd's layout on a local store (no log, no backup): a deleted facet's files go.
    const durability = opts.durability;
    const removesFacets =
      !!opts.openSql.deleteFacet &&
      opts.format === "workerd" &&
      (opts.openSql.decidesFacetDeletes ||
        (!opts.backup && !durability.capturePages && !durability.captureChanges));
    state.facets = createFacets(
      {
        ...opts,
        epoch: () => this.#epoch,
        removeStored: removesFacets ? (cellKey) => opts.openSql.deleteFacet?.(cellKey) : undefined,
        forget: (h) => this.#facets.delete(h),
        classWorker: () => ({
          exports: opts.exports ?? {},
          classOf: opts.classOf ?? ((s) => s),
          codec: opts.codec,
          asyncRoot: root,
          bindsAsyncLocalStorage: !!opts.bindsAsyncLocalStorage,
          enhancedErrors: !!opts.enhancedErrors,
          redirects: opts.redirects,
          requestSignal: opts.requestSignal,
          sqlExtensions: opts.sqlExtensions,
          deleteAllPreservesAlarm: opts.deleteAllPreservesAlarm,
          sqlExperimental: opts.sqlExperimental,
        }),
        get env() {
          return opts.env;
        },
        get redirects() {
          return opts.redirects;
        },
        get enhancedErrors() {
          return opts.enhancedErrors;
        },
        isolated: this.#isolated,
        closed: () => this.#closed,
      },
      (name, cls, env, id, props, cellKey, worker) => {
        const facet = new ObjectHost({
          ...opts,
          ...worker,
          // celld's facet stream: <parent>/facets/<SHA-256(name)[0..16] hex> (engine_api.rs);
          // workerd's facet lane: <parent's>/<name, URI-encoded>/ (cluster/log.rs facet_prefix)
          // (or beneath a facet that runs in an isolate: `cellKey`).
          cellKey: cellKey ?? `${opts.cellKey}/facets/${facetSegment(name, opts.format)}`,
          id,
          cls,
          env,
          props,
          onAlarmChange: undefined,
          // A facet is part of its root's cell: no lease of its own, the root's epoch.
          acquire: undefined,
          epoch: this.#epoch,
          facet: true,
          exportName: undefined,
        });
        this.#facets.add(facet); // closed with its root
        return facet;
      },
      // a facet's host that another isolate's class replaces: closed first (#500)
      (facet) => {
        this.#facets.delete(facet);
        return facet.close();
      },
    );
    const root: AsyncRoot = (fn) => (opts.asyncRoot ? opts.asyncRoot(fn) : fn());
    this.#root = root;
    let cls = opts.cls;
    let env = opts.env;
    // Each instance runs its constructor and its events in one I/O context of its own, as a
    // workerd actor keeps one IoContext while it lives (core/io-context.ts): a new instance (a
    // wake from hibernation, a restart, a new class) a new one.
    const construct = () => {
      const io = newIoContext({ actor: true, bindsAsyncLocalStorage: opts.bindsAsyncLocalStorage });
      this.#io = io;
      setIoContextOf(state.storage, io);
      try {
        // The object is the current one in its constructor as in its events. Without async context
        // (a browser) the one whose event creates it would be, and its own SQL cursors refused.
        root(() => {
          this.#waited = { n: 0 };
          return runAsObject(state.storage, () => (this.#instance = new cls(state, env)));
        });
      } catch (e) {
        // workerd (worker.c++): a constructor that throws resets the object
        // ("broken.constructorFailed"), failing the events it was built for with what it threw.
        this.#breakOn(e, "constructor");
      }
    };
    this.#construct = construct;
    this.#replace = (c, e, props, worker) => {
      cls = c;
      env = e;
      const loaded = opts.sqlExtensions ?? [];
      Object.assign(opts, worker, { env: e });
      ofWorker();
      if (!this.#dbClosed)
        for (const ext of opts.sqlExtensions ?? [])
          if (!loaded.includes(ext)) this.#db.loadExtension(ext);
      state.props = props;
      this.restart();
    };
    const load = opts.backup?.load;
    const replay = opts.backup?.replay;
    const acquire = opts.acquire;
    const seed = opts.facet ? undefined : opts.seed;
    if (!load && !replay && !acquire && !seed) {
      this.#nameFromMetadata(state);
      construct();
      return;
    }
    // Restore-on-open: events queue behind the closed gate until the image is in.
    void this.#gate
      .runClosed(async () => {
        if (acquire) {
          const lease = await acquire(this.cellKey);
          if (!lease) throw new CellOwnedElsewhereError(this.cellKey);
          this.#epoch = lease.epoch;
          this.#release = lease.release;
          lease.lost.addEventListener(
            "abort",
            () => this.#breakOn(new Error(`lease of ${this.cellKey} lost`)),
            {
              once: true,
            },
          );
        }
        // Under a lease (the cell's own, or its root's for a facet) the bucket is the cell's
        // truth: a local file kept from an earlier ownership is older than what other owners
        // wrote since, and may hold commits that never became durable.
        await this.#catchUp(this.#epoch !== undefined);
        if (opts.facet) this.#tables.rescope(this.#exec);
        else {
          this.#initWake();
          // After the wake row exists: an alarm the seed sets bumps its sequence, so the commit
          // publishes it to the fleet's wake index, as an alarm a first event sets would be.
          if (seed) await this.#runSeed(seed);
          this.#scheduleRestoredAlarm(opts.onAlarmChange);
        }
        this.#nameFromMetadata(state);
        construct();
      })
      .catch((e) => this.#breakOn(e));
  }

  /**
   * Takes an image if the cell changed since the last successful save and hands
   * it to `backup.save`. Taken synchronously between events → a consistent image.
   * Skipped while an async transaction() holds the database or a save is running.
   */
  backupIfDirty(reason: BackupInfo["reason"], now: number): Promise<void> {
    const b = this.#backup;
    if (!b || this.broken || this.#saving || this.#seq === this.#backedUpSeq)
      return this.#saving ?? Promise.resolve();
    if (!this.#driver.image)
      return Promise.reject(new Error("SyncSqlDriver has no image(): cannot back up"));
    if (this.#sql.held) return Promise.resolve(); // mid-transaction: next round
    this.#sql.commit();
    const seq = this.#seq;
    let logSeq = 0;
    try {
      logSeq = Number(this.#driver.exec(LOG_SEQ_READ, []).rows[0]?.[0] ?? 0);
    } catch {
      // no _cf_LOG yet
    }
    // Page for page (a storage may fold it into a page log whose later frames come from the
    // real file: a VACUUM INTO image has another layout); VACUUM INTO without a page image.
    const image = this.#driver.pageImage?.() ?? this.#driver.image();
    this.#saving = b
      .save(this.cellKey, image, { seq, takenAt: now, reason, logSeq })
      .then(
        () => {
          this.#backedUpSeq = Math.max(this.#backedUpSeq, seq);
        },
        (e) => b.onError?.(this.cellKey, e),
      )
      .finally(() => (this.#saving = undefined));
    return this.#saving;
  }

  /**
   * Runs one event of the object (inside `deliver`) as a traced invocation: its root span, its
   * logs and the spans of its subrequests, continuing the caller's trace (`parent`). Untraced
   * without telemetry.
   */
  traced<T>(
    event: InvocationEvent,
    parent: SpanContext | undefined,
    fn: () => Promise<T>,
    outcome?: (result: T, root: Attributes) => void,
  ): Promise<T> {
    const t = this.#telemetry;
    if (!t) return fn();
    return t.telemetry.invocation(
      {
        service: t.service,
        entrypoint: t.entrypoint,
        durableObjectId: t.id,
        event,
        parent,
      },
      fn,
      outcome,
    );
  }

  /**
   * Input gate → handler → commit → output gate (durability) → result.
   *
   * Events are queued and STARTED synchronously by a pump only while the gate
   * is open: the first storage op of a handler closes the gate before the
   * next event can start (checking the gate in an `await` continuation is too
   * late — every queued continuation would see it open).
   */
  deliver<T>(fn: (instance: any, state: DurableObjectState) => T | Promise<T>): Promise<T> {
    // A broken host reports why it broke even once it is closed: a host retired because its
    // cell is owned by another node fails its queued events with that cause, so the runtime
    // sends each of them to the owner instead of failing it as closed.
    if (this.broken) return Promise.reject(this.#initFailed());
    if (this.#closed)
      return Promise.reject(new ObjectClosedError(this.cellKey, { notStarted: true }));
    return new Promise<T>((resolve, reject) => {
      this.#queue.push(() => {
        if (this.broken) return reject(this.#initFailed());
        if (this.#closed) return reject(new ObjectClosedError(this.cellKey, { notStarted: true }));
        let started: Promise<T>;
        this.#running.add(reject);
        this.#active++;
        try {
          started = Promise.resolve(
            this.#root(() =>
              inIoContext(this.#io, () =>
                this.state.storage.runEvent(() =>
                  inObjectEvent(this.state.storage, () => fn(this.#instance, this.state)),
                ),
              ),
            ),
          );
        } catch (e) {
          started = Promise.reject(e);
        }
        const done = () => {
          this.#running.delete(reject);
          this.#active--;
          this.lastActive = this.#now();
          if (!this.#active && !this.#queue.length) this.#notifyIdle();
        };
        started.then(
          (r) => {
            this.#pinIfStandardWebSocket(r);
            r = this.#pinWhileStreaming(r);
            this.#barrier().then(
              () => (done(), resolve(r)),
              (e) => (done(), reject(e)),
            );
          },
          (e) =>
            this.#barrier().then(
              () => (done(), reject(e)),
              (e2) => (done(), reject(e2)),
            ),
        );
      });
      this.#pump();
    });
  }

  #queue: (() => void)[] = [];
  #pumpWaiting = false;
  #pump = (): void => {
    this.#pumpWaiting = false;
    while (this.#queue.length && this.#gate.isOpen) {
      // A database closed while idle: reopen it (and catch up) before anything runs.
      if (this.#dbClosed) {
        this.#dbClosed = false;
        void this.#gate
          .runClosed(async () => {
            this.#open();
            // The lease was held throughout: a kept file is current, an empty one is restored.
            await this.#catchUp(false);
          })
          .catch((e) => this.#breakOn(e));
        continue;
      }
      // Waking from hibernation: the constructor runs again before the event (and may
      // close the gate with blockConcurrencyWhile, which the loop then respects).
      if (this.#hibernated) {
        this.#hibernated = false;
        this.#construct?.();
        continue;
      }
      this.#queue.shift()!();
    }
    if (this.#queue.length && !this.#pumpWaiting) {
      this.#pumpWaiting = true;
      this.#gate.onOpen(this.#pump);
    }
  };

  async #barrier(): Promise<void> {
    try {
      this.#sql.commit();
      await this.#out.barrier();
    } catch (e) {
      this.#breakOn(e, "storage");
      try {
        this.#sql.rollback();
      } catch {}
      throw new BrokenObjectError(e);
    }
  }

  /**
   * Settles once no event is in flight or queued (a response body still streaming is not an
   * event: its handler has returned). The runtime waits for it, within a grace period, before
   * it closes the database on shutdown.
   */
  /** No event in flight or queued. */
  /** The object's Worker's `enhanced_error_serialization` (its constructor's `enhancedErrors`). */
  get enhancedErrors(): boolean {
    return !!this.#opts.enhancedErrors;
  }

  /**
   * `req`, a request a stub's `fetch()` delivers, as the object receives it: its signal its own
   * by the Worker's flags (`calledWith`), which also aborts when the host closes (`closingWith`).
   */
  received(req: Request): Request {
    return receivedRequest(calledRequest(req, this.#opts.requestSignal, this.closing));
  }

  get idle(): boolean {
    return !this.#active && !this.#queue.length;
  }
  settled(): Promise<void> {
    if (!this.#active && !this.#queue.length) return Promise.resolve();
    return new Promise((resolve) => this.#idleWaiters.push(resolve));
  }
  #idleWaiters: (() => void)[] = [];
  #notifyIdle(): void {
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const w of waiters) w();
  }

  /** Closed for good: storage calls throw ObjectClosedError. */
  #closed = false;
  readonly #closing = new AbortController();
  /** Aborts when the host is shutting down: the signal of the requests it is handed. */
  get closing(): AbortSignal {
    return this.#closing.signal;
  }
  /** The first step of a shutdown: requests in flight see their signal abort. */
  shutdown(): void {
    if (this.#closing.signal.aborted) return;
    this.#closing.abort(new ObjectClosedError(this.cellKey));
    for (const facet of this.#facets) facet.shutdown();
  }

  /** Settles once the cell lease is released (a store closed earlier would keep it held). */
  close(): Promise<void> {
    this.shutdown();
    this.#closed = true;
    this.#sql.abandon(new ObjectClosedError(this.cellKey));
    for (const facet of this.#facets) void facet.close();
    this.#facets.clear();
    // The facets in isolates end with it too, as on workerd: a store may let one worker alone
    // hold a facet's database (an OPFS pool), and its next class may run in another isolate.
    const isolated = [...this.#isolated];
    this.#isolated.clear();
    this.facetsGone = Promise.all(isolated.map((t) => atMost(LET_GO_MS, t.letGo())));
    if (!this.#dbClosed) this.#db.close();
    // Events still queued fail (each checks #closed first); nothing more runs here.
    for (const queued of this.#queue.splice(0)) queued();
    this.#notifyIdle();
    // Hand the cell over at once instead of letting the lease expire.
    const released = this.#release?.().catch(() => {});
    this.#release = undefined;
    return released ?? Promise.resolve();
  }
  #release: (() => Promise<void>) | undefined;
  /** The hosts of this cell's facets: their databases close with the root's. */
  readonly #facets = new Set<ObjectHost>();
  /** Its facets that run in isolates, which let their databases go when it closes. */
  readonly #isolated = new Set<IsolatedFacetTarget>();
  /** Once closed: settles when those isolates let the databases go. */
  facetsGone: Promise<unknown> = Promise.resolve();

  /**
   * Brings the local database to the storage's state: restores the image, then replays the log.
   * Without `rebuild` only an empty database is restored (the local file is the primary copy);
   * with it, a non-empty one is replaced too — dropped first when the storage has no image.
   */
  async #catchUp(rebuild: boolean): Promise<void> {
    const { load, replay } = this.#backup ?? {};
    if (!load && !replay) return;
    const d = this.#driver;
    const empty = Number(d.exec("SELECT count(*) FROM sqlite_master", []).rows[0][0]) === 0;
    if (!empty && !rebuild) return;
    // The local copy, offered to a storage that can tell whether it is current.
    // Page for page: the storage's later frames come from this file, not a VACUUM INTO image.
    const local = !empty && d.image ? () => d.pageImage?.() ?? d.image?.() : undefined;
    const image = await load?.(this.cellKey, local);
    if (image === "keep") return;
    if (image) {
      if (!d.restore) throw new Error("SyncSqlDriver has no restore(): cannot restore a backup");
      d.restore(image);
    } else if (!empty) {
      // Indexes and triggers go with their tables; sqlite_* tables cannot be dropped. Foreign
      // keys are off meanwhile, so a parent table can go before its children.
      const objects = d.exec(
        "SELECT type, name FROM sqlite_master WHERE type IN ('view', 'table') AND name NOT LIKE 'sqlite_%'",
        [],
      ).rows;
      const fk = Number(d.exec("PRAGMA foreign_keys", []).rows[0][0]);
      d.exec("PRAGMA foreign_keys = OFF", []);
      try {
        for (const [type, name] of objects)
          d.exec(`DROP ${type} IF EXISTS "${String(name).replace(/"/g, '""')}"`, []);
      } finally {
        d.exec(`PRAGMA foreign_keys = ${fk}`, []);
      }
    }
    // Then every logged transaction the image does not contain, in order.
    if (replay) await this.#replayLog(replay);
  }

  /** Applies log segments newer than the database's own log sequence (restore path). */
  async #replayLog(replay: NonNullable<CellBackup["replay"]>): Promise<void> {
    const d = this.#driver;
    d.exec(LOG_TABLE, []);
    const row = d.exec(LOG_SEQ_READ, []).rows[0];
    const after = Number(row?.[0] ?? 0);
    for await (const seg of replay(this.cellKey, after)) {
      if (!d.applyChangeset)
        throw new Error("SyncSqlDriver cannot apply changesets: cannot replay a log");
      d.exec("BEGIN", []);
      try {
        for (const ddl of seg.ddl) d.exec(ddl, []);
        d.applyChangeset(seg.changeset);
        for (const [sql, params] of seg.statements) d.exec(sql, params);
        d.exec(LOG_SEQ_WRITE, [seg.logSeq]);
        d.exec("COMMIT", []);
      } catch (e) {
        d.exec("ROLLBACK", []);
        throw e;
      }
    }
  }

  readonly #kv: SyncKvStorage;

  /**
   * Runs the cell's seed before the object's first construction. Foreign keys are off meanwhile
   * (an import may write a child row before its parent), and the seed's writes commit through
   * the storage's own path, so they are logged and durable before any event runs.
   */
  async #runSeed(seed: SeedFn): Promise<void> {
    const sql = this.#sql;
    const exec = (q: string, params: unknown[] = []) => sql.internalExec(q, params);
    const commit = async () => {
      sql.commit();
      await this.#out.barrier();
    };
    const tables = this.#tables;
    const userObjects = () =>
      exec(
        "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
      ).rows as [string, string][];
    const readState = (): CellSeedState => {
      exec(IMPORT_TABLE);
      const v = exec("SELECT state FROM _cf_IMPORT WHERE id = 1").rows[0]?.[0];
      return v === "started" || v === "done" ? v : "none";
    };
    let state = readState();
    await commit();
    const cell: CellSeed = {
      id: this.state.id,
      get state() {
        return state;
      },
      setState: (s) => {
        exec("INSERT OR REPLACE INTO _cf_IMPORT (id, state) VALUES (1, ?)", [s]);
        state = s;
      },
      hasData: () => {
        if (userObjects().length) return true;
        tables.init(exec);
        if (tables.storedAlarm(exec) !== null) return true;
        for (const _ of tables.kvList(exec, { limit: 1 })) return true;
        return false;
      },
      reset: () => {
        for (const [type, name] of userObjects())
          exec(`DROP ${type} IF EXISTS "${name.replace(/"/g, '""')}"`);
        this.#kv.deleteAll();
        tables.deleteAlarm(exec);
      },
      exec: (q, params) => exec(q, params),
      kvPut: (key, value) => this.#kv.put(key, value),
      setAlarm: (at) => (at === null ? tables.deleteAlarm(exec) : tables.setAlarm(exec, at)),
      commit,
    };
    const d = this.#driver;
    const fk = Number(d.exec("PRAGMA foreign_keys", []).rows[0][0]);
    d.exec("PRAGMA foreign_keys = OFF", []);
    try {
      await seed(cell);
      await commit();
    } catch (e) {
      // What the failed seed left uncommitted is not kept.
      sql.rollback();
      throw e;
    } finally {
      d.exec(`PRAGMA foreign_keys = ${fk}`, []);
    }
  }

  #construct?: () => unknown;
  #replace?: (cls: DurableObjectClass, env: unknown, props: unknown, worker: ClassWorker) => void;
  #root: AsyncRoot = (fn) => fn();
  /** The instance's I/O context (set as it is constructed). */
  #io: IoContext | undefined;
  readonly #open: () => void;
  #epoch: number | undefined;

  /**
   * celld gives each run of a facet its own scope and moves the facet database's rows to it
   * on open (storage.rs open_embedded); doing the same here reads a facet database celld
   * wrote, whatever scope it used.
   */
  /**
   * celld's alarm publication identity (storage/wake_record.rs initialize): one `_cf_WAKE`
   * row per cell carrying the writer epoch; triggers bump its sequence on every alarm change.
   */
  #initWake(): void {
    if (!this.#epoch || !this.#opts.durability.publishWake || this.#tables.format !== "celld")
      return;
    const scope = scopeOf(this.cellKey);
    for (const ddl of CELLD_SCHEMA) this.#driver.exec(ddl, []);
    this.#driver.exec(
      `INSERT INTO _cf_WAKE(scope,epoch,sequence,at_ms)
       VALUES(?1,?2,0,(SELECT at_ms FROM _cf_ALARM WHERE scope=?1))
       ON CONFLICT(scope) DO UPDATE SET epoch=excluded.epoch WHERE excluded.epoch>_cf_WAKE.epoch`,
      [scope, this.#epoch.toString(16).padStart(16, "0")],
    );
    this.#wakeSeq = this.#wakeRow()?.sequence;
  }
  /**
   * A cell restored on open may carry an alarm armed by its previous owner (another node, or
   * celld). This node owns the cell now, so the alarm is its to fire: hand it to the scheduler,
   * which otherwise only hears of alarms set here (or of a later wake-index poll).
   */
  #scheduleRestoredAlarm(onAlarmChange?: (at: number) => void): void {
    const at = this.#tables.storedAlarm(this.#exec);
    this.#publishedAt = at;
    if (at == null) return;
    onAlarmChange?.(at);
    // workerd's alarm index: the alarm the object came with is indexed under this node
    // (only ever earlier), as workerd does when an object opens.
    const publish = this.#opts.durability.publishWake;
    if (publish && this.#tables.format === "workerd" && this.#epoch)
      void publish(this.cellKey, {
        epoch: this.#epoch,
        sequence: 0,
        at,
        name: this.state?.id.name ?? this.#tables.storedName(this.#exec),
        opened: true,
      }).catch(() => {});
  }
  /** The alarm last published to workerd's index (or found on open). */
  #publishedAt: number | null = null;
  #tables: ObjectTables;
  /** The driver as the tables' statement runner (no `_cf_` check: these are internal reads). */
  readonly #exec = (sql: string, params: unknown[] = []) => this.#driver.exec(sql, params);
  #wakeSeq: number | undefined;
  #wakeRow(): { epoch: number; sequence: number; at: number | null } | undefined {
    try {
      const r = this.#driver.exec("SELECT epoch, sequence, at_ms FROM _cf_WAKE WHERE scope = ?", [
        scopeOf(this.cellKey),
      ]).rows[0];
      return r
        ? {
            epoch: Number.parseInt(String(r[0]), 16),
            sequence: Number(r[1]),
            at: r[2] == null ? null : Number(r[2]),
          }
        : undefined;
    } catch {
      return undefined;
    }
  }
  /**
   * After a commit: if it changed the alarm, a publication to run once the commit is durable
   * (celld publishes after replication).
   */
  #wakeAfterCommit(): (() => Promise<void>) | undefined {
    const publish = this.#opts.durability.publishWake;
    if (!publish || this.#opts.facet || !this.#epoch) return undefined;
    if (this.#tables.format === "workerd") {
      // workerd's alarm index (no _cf_WAKE): publish when the stored alarm changed.
      const at = this.#tables.storedAlarm(this.#exec);
      if (at === this.#publishedAt) return undefined;
      this.#publishedAt = at;
      const wake = { epoch: this.#epoch, sequence: 0, at, name: this.state?.id.name };
      return () => publish(this.cellKey, wake);
    }
    const row = this.#wakeRow();
    if (!row || row.sequence === this.#wakeSeq) return undefined;
    this.#wakeSeq = row.sequence;
    return () => publish(this.cellKey, row);
  }
  readonly #opts: {
    durability: CellDurability;
    facet?: boolean;
    enhancedErrors?: boolean;
    requestSignal?: RequestSignalFlags;
  };
  readonly #telemetry?: { telemetry: Telemetry; service: string; entrypoint: string; id: string };

  /**
   * celld records the name an object was addressed by (`_cf_METADATA.actor_name`) and gives it
   * back as `ctx.id.name` when the object is woken by id alone (an alarm, a wake entry) —
   * celld's own queue cells rely on it. Both directions here: restore it, and record it.
   */
  #nameFromMetadata(state: { id: DurableObjectId }): void {
    if (this.#opts.facet) return;
    // Reading only: no DDL or write outside a logged transaction (a changeset log replays
    // only what it captured). The name is recorded with the cell's first storage write.
    if (state.id.name !== undefined) return;
    const name = this.#tables.storedName(this.#exec);
    if (name !== undefined)
      (state as { id: DurableObjectId }).id = new DurableObjectIdClass(state.id.toString(), name);
  }

  // ---- hibernation ---------------------------------------------------------------------
  #active = 0;
  #hibernated = false;
  #pinned = 0;
  readonly #now: () => number;
  /** Time of the last event's completion (the runtime's idle sweep reads it). */
  lastActive: number;

  get hibernated(): boolean {
    return this.#hibernated;
  }

  /**
   * A 101 response whose server end was accepted with `accept()` (not acceptWebSocket)
   * holds a standard WebSocket: the object cannot hibernate until that socket closes —
   * as on Cloudflare, only the hibernation API lets an object sleep with open sockets. It is
   * closed when its session ends, whichever way: an end its listener failed is CLOSED with no
   * `close` event (statewalker/cellb.dev#599).
   */
  #pinIfStandardWebSocket(r: unknown): void {
    const server = (
      r as { webSocket?: { peer?: { accepted: boolean; hibernatable: boolean } & EventTarget } }
    )?.webSocket?.peer;
    if (!server || server.hibernatable || !server.accepted) return;
    this.#pinned++;
    const unpin = () => {
      this.#pinned--;
    };
    // An end of another copy of the pair module (a bundle's own) unpins with its `close` event.
    // It returns nothing: a value would be warned about, as Worker code's (#601).
    if (!whenSessionEnds(server, unpin))
      server.addEventListener(
        "close",
        () => {
          unpin();
        },
        { once: true },
      );
  }

  /**
   * A response whose body is still being read keeps the object in memory, as on workerd: the
   * request is not over until its body is. The body is handed on through a stream that pulls
   * from it; the pin goes when the body ends, fails or is cancelled, or when the reader drops
   * the response unread (garbage-collected), so an ignored body does not pin the object forever.
   */
  #pinWhileStreaming<T>(r: T): T {
    // A body the object locked or read is handed on as it is (and pins nothing).
    if (!(r instanceof Response) || r.status === 101 || !r.body || r.bodyUsed || r.body.locked)
      return r;
    const source = r.body.getReader();
    let held = true;
    const unpin = () => {
      if (!held) return;
      held = false;
      this.#pinned--;
      this.lastActive = this.#now();
    };
    // A byte stream, as the platform's and workerd's bodies are (BYOB readers work). Chunks are
    // copied: enqueueing into a byte stream detaches their buffers, which the object may keep.
    const underlying: UnderlyingByteSource = {
      type: "bytes",
      async pull(c) {
        try {
          for (;;) {
            const { done, value } = await source.read();
            if (done) {
              unpin();
              c.close();
              c.byobRequest?.respond(0);
              return;
            }
            const view = value as ArrayBufferView;
            if (!ArrayBuffer.isView(view))
              throw new TypeError("a response body chunk must be bytes");
            if (!view.byteLength) continue; // a byte stream takes no empty chunk
            c.enqueue(new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice());
            return;
          }
        } catch (e) {
          unpin();
          c.error(e);
          void source.cancel(e).catch(() => {});
        }
      },
      cancel(reason) {
        unpin();
        return source.cancel(reason);
      },
    };
    const body = new ReadableStream(underlying);
    // It holds what the object's held: a length known there is known here (body-length.ts).
    carryBodyLength(r.body, body);
    // workerd's Response, as the object's was (statewalker/cellb.dev#530): its status text and
    // headers as the object gave them.
    const wrapped = new WorkersResponse(body, r) as Response & { cf?: unknown };
    const { cf } = r as { cf?: unknown };
    if (cf !== undefined) wrapped.cf = cf;
    this.#pinned++;
    // Watched through its underlying source, a plain object the stream holds while it lives: a
    // browser may drop the JS wrapper of a platform stream that is still being read (and make a
    // new one when it is asked for), which would unpin a body still streaming.
    droppedBodies?.register(underlying, unpin);
    return wrapped as T;
  }

  /**
   * How many `waitUntil()` promises of this instance are not settled. As on workerd, it stays in
   * memory until they are: a Workflow's engine dropped before would run again a step that still
   * runs. The next instance (after a reset) has a count of its own.
   */
  #waited = { n: 0 };
  #waitFor(p: Promise<unknown>): void {
    const waited = this.#waited;
    waited.n++;
    const settled = () => {
      waited.n--;
      // idle from now on
      if (this.#waited === waited) this.lastActive = this.#now();
    };
    p.then(settled, settled);
  }

  /**
   * Drops the instance when nothing runs: no event in flight or queued, no `waitUntil()` work, no
   * open async transaction, no standard WebSocket. Storage, alarms and hibernatable sockets stay; the
   * next event constructs the class again. Returns whether it hibernated.
   */
  hibernate(): boolean {
    if (
      this.#hibernated ||
      this.broken ||
      this.#active ||
      this.#waited.n ||
      this.#queue.length ||
      this.#sql.held ||
      this.#pinned
    )
      return false;
    if (!this.#gate.isOpen) return false;
    this.#sql.commit();
    this.#instance = undefined;
    this.#hibernated = true;
    return true;
  }
  #dbClosed = false;
  /**
   * Closes the database of a hibernated cell (the cell lease stays); the next event reopens it.
   * A cell with changes its backup has not taken yet stays open. Returns whether it closed.
   */
  closeDatabase(): boolean {
    if (!this.#hibernated || this.#dbClosed || this.#queue.length || !this.#gate.isOpen)
      return false;
    if (this.#backup && (this.#saving || this.#seq !== this.#backedUpSeq)) return false;
    this.#db.close();
    this.#dbClosed = true;
    return true;
  }
  /** A facet started again on another class (after its abort, #500): a fresh instance of `cls`
   * over the SAME database, with what its class's Worker gives it. */
  replaceClass(cls: DurableObjectClass, env: unknown, props: unknown, worker: ClassWorker): void {
    this.#replace?.(cls, env, props, worker);
  }
  /** Replaces the instance with a fresh one on the SAME database (facet abort/delete). */
  restart(): void {
    if (this.#dbClosed) return; // the next event reopens it with a fresh instance
    this.#construct?.();
  }
}

/**
 * How long (ms) a closed object's next instance waits for an isolate to let a facet go: loaded code
 * that never yields, or whose thread ended, never answers, and must not hold up the other facets.
 */
const LET_GO_MS = 2_000;

/** Settles with `p`, however it ends, or after `ms`. */
function atMost(ms: number, p: Promise<unknown>): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    p.then(done, done);
  });
}

/** Unpins the objects whose streamed response bodies were dropped unread. */
const droppedBodies =
  typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry<() => void>((unpin) => unpin())
    : undefined;

/**
 * `ctx.facets` (celld docs/services/durable-object-facets.md): named child objects with a
 * SQLite database of their own (`<cellKey>/facets/<name>`), started on first call from a
 * class (or class handle) returned by the callback; the name alone selects the database.
 */
interface FacetTarget {
  /** `started`: the facet had started when the stub made the call (see local). */
  call(method: string, args: unknown[], started?: boolean): Promise<unknown>;
  fetch(req: Request): Promise<Response>;
  /** The host of a facet of this realm's class: a stub binds to its instance (get). */
  host?: ObjectHost;
  restart(): void | Promise<void>;
  delete(): Promise<void>;
  /** Ends the facet for good, its database closed (a facet whose files a delete removes). */
  end?(): Promise<void>;
  /** The facet was aborted: one of another realm's class is aborted there too. */
  aborted?(reason: unknown): Promise<void>;
}

/** A facet of isolated loaded code. */
interface IsolatedFacetTarget extends FacetTarget {
  /**
   * Lets the database go before the facet's next class opens it: the isolate closes it (an
   * older isolate, without `close`, restarts the instance), and the facets it started from this
   * realm's classes close here.
   */
  letGo(): Promise<void>;
  /** Its isolate ended (out of memory, aborted, disposed): what its calls fail with. */
  broken?: { reason: unknown };
  /** No longer told when its isolate ends (another target took its facet). */
  unwatch(): void;
  /** Called when its isolate ends: `gone` settles once the facet's database is closed. */
  onBroken?(gone: Promise<unknown>): void;
}

function createFacets(
  parent: {
    id: DurableObjectId;
    env: unknown;
    cellKey: string;
    epoch?: () => number | undefined;
    format?: StorageFormat;
    /**
     * What removes facet `cellKey`'s stored files and its facets' (none open), as workerd does;
     * undefined when the store keeps no such files (the facet is emptied instead).
     */
    removeStored?: (cellKey: string) => (() => void) | undefined;
    /** Facet `cellKey` is about to start in an isolate (ObjectHost's option). */
    isolatedFacet?: (cellKey: string) => void;
    /** A facet's host closed for good: no longer closed with its root. */
    forget?: (h: ObjectHost) => void;
    /** What a facet of a class that names no Worker has: the parent's own. */
    classWorker: () => ClassWorker;
    /** The facets that hold a database in an isolate, for the object's host to end them. */
    isolated: Set<IsolatedFacetTarget>;
    /** The object's host is closed: none of its facets starts or is called. */
    closed: () => boolean;
    /** ObjectHost's option. */
    facetsReady?: Promise<unknown>;
    /** Runs the facets started from classes of another realm (ObjectHost's option). */
    facetsElsewhere?: HostedFacets;
    /** The compatibility flags a facet stub's `fetch` follows redirects under. */
    redirects?: RedirectPolicy;
    /** The parent's Worker's `enhanced_error_serialization`: a facet stub's arguments' mode. */
    enhancedErrors?: boolean;
  },
  spawn: (
    name: string,
    cls: DurableObjectClass,
    env: unknown,
    id: DurableObjectId,
    props?: unknown,
    /** The facet's cell key, when not the parent's own facet's (beneath an isolated facet). */
    cellKey?: string,
    /** The class's Worker, when its handle says it: else the parent's. */
    worker?: ClassWorker,
  ) => ObjectHost,
  closeHost: (h: ObjectHost) => Promise<void>,
) {
  const running = new Map<string, Promise<FacetTarget>>();
  const cellKeyOf = (name: string) =>
    `${parent.cellKey}/facets/${facetSegment(name, parent.format)}`;
  // abort() stops the stubs handed out so far (their calls throw the reason); a later
  // get() starts the facet again on the same database, from its start, which may give another
  // class — as workerd and celld do (#500).
  const generation = new Map<string, { n: number; reason?: unknown }>();
  // An aborted facet, settling: its next start waits for it, so a new instance (maybe of another
  // class, maybe in another isolate) never opens the database while the old one holds it.
  const settling = new Map<string, Promise<void>>();
  const settle = (name: string, after: Promise<unknown>) => {
    const settled: Promise<void> = Promise.all([settling.get(name), after])
      .then(() => {})
      .catch(() => {})
      .finally(() => {
        if (settling.get(name) === settled) settling.delete(name);
      });
    settling.set(name, settled);
  };
  // Each facet's host in this realm, kept across an abort: the facet's next class, if it runs in
  // this realm too, takes the same host and database (one in memory would not survive a close).
  const hosts = new Map<string, ObjectHost>();
  // Each facet's isolated class and cell, kept across an abort: if the next class is another (a
  // new code id, another isolate), the old one lets the database go before the new one opens it.
  const isolates = new Map<
    string,
    { iso: IsolatedClass; cellKey: string; target: IsolatedFacetTarget }
  >();
  // The facets whose last class ran in another realm (`parent.facetsElsewhere`): that realm
  // holds the database until the facet's next class, if it runs elsewhere, has it let go.
  const away = new Set<string>();
  // Each facet's last target: what a delete after an abort reaches (the host or isolated class
  // that still holds the database, or the realm the facet runs in).
  const last = new Map<string, FacetTarget>();
  // Each facet's last start callback: a delete that must empty the database of a facet whose
  // isolate ended starts it again to do so.
  const starts = new Map<string, () => unknown>();
  const remember = <T extends FacetTarget>(name: string, target: T): T => {
    last.set(name, target);
    return target;
  };
  // The facets started (their start settled): a call reaches one at once, as workerd's does.
  const started = new WeakSet<Promise<FacetTarget>>();
  /**
   * A facet of this realm's class, reached as workerd reaches one: a Durable Object stub over JS
   * RPC (statewalker/cellb.dev#551). What its method throws crosses in its Worker's mode, marked
   * `remote` and with the object's `durableObjectId` (in workerd, the root's: a facet's actor's),
   * which an enhanced copy carries; a call that reaches the facet started also gets the id on the
   * exception itself, in either mode (the caller's: the parent's, see thrownAcrossRpc), as does a
   * method it lacks. What its fetch() throws crosses marked `remote`, without the id. A facet its
   * own code reset fails the calls with what broke it, as a Durable Object (namespace.ts).
   */
  const local = (h: ObjectHost): FacetTarget => {
    const id = parent.id.toString();
    const reset =
      (remote: boolean) =>
      (e: unknown): never => {
        if (!(e instanceof BrokenObjectError && e.byCode)) throw e;
        throw crossedError(e.cause, h.enhancedErrors, { remote, durableObjectReset: true });
      };
    return {
      host: h,
      call: (method, args, started) => {
        const detailId = started ? id : undefined;
        return h
          .deliver(async (obj) => {
            const fn = obj[method];
            if (typeof fn !== "function")
              throw crossedError(
                new TypeError(`The RPC receiver does not implement the method "${method}".`),
                h.enhancedErrors,
                { detailId },
              );
            try {
              return await Reflect.apply(fn, obj, args);
            } catch (e) {
              throw crossedError(e, h.enhancedErrors, { durableObjectId: id, detailId });
            }
          })
          .then(
            // what the result sends by reference belongs to the facet, as workerd serializes it
            // there (a function's or an RpcTarget's calls run in the facet)
            (r) =>
              runAsObject(h.state.storage, () => cross(r, undefined, undefined, h.enhancedErrors)),
            reset(false),
          );
      },
      fetch: (req) =>
        h
          .deliver(async (obj) => {
            if (typeof obj.fetch !== "function")
              throw crossedError(
                new Error("Handler does not export a fetch() function."),
                h.enhancedErrors,
              );
            try {
              return await obj.fetch(h.received(req));
            } catch (e) {
              throw crossedError(e, h.enhancedErrors);
            }
          })
          // workerd marks it `remote` when the fetch reached the facet
          .catch(reset(true)),
      restart: () => h.restart(),
      delete: async () => {
        await h.deliver((_o, state) => state.storage.deleteAll());
        h.restart();
      },
      end: async () => {
        await h.close();
        parent.forget?.(h);
      },
    };
  };
  /**
   * The facets that an isolated facet (`root`), or one of its own, starts from this realm's
   * classes: they run here, beneath it (its key in this realm), as its own facets would.
   */
  const hostedBeneath = (root: string) => {
    const at = new Map<string, ReturnType<typeof createFacets>>();
    const spawned = new Set<ObjectHost>();
    const facetsAt = (parentKey: string) => {
      if (parentKey !== root && !parentKey.startsWith(`${root}/facets/`))
        throw new Error(`${parentKey} is not a facet of ${root}`);
      let facets = at.get(parentKey);
      if (!facets) {
        facets = createFacets(
          { ...parent, cellKey: parentKey },
          (name, cls, env, id, props, _cellKey, worker) => {
            const h = spawn(
              name,
              cls,
              env,
              id,
              props,
              `${parentKey}/facets/${facetSegment(name, parent.format)}`,
              worker,
            );
            spawned.add(h);
            return h;
          },
          // a host that another isolate's class replaces (#500): closed first, not kept
          (h) => {
            spawned.delete(h);
            return closeHost(h);
          },
        );
        at.set(parentKey, facets);
      }
      return facets;
    };
    const facet = (parentKey: string, name: string, cls: ClassHandle) =>
      facetsAt(parentKey).get(name, () => ({ class: cls }));
    const hosted: HostedFacets = {
      call: async (parentKey, name, cls, method, args) =>
        facet(parentKey, name, cls)[method](...args),
      fetch: async (parentKey, name, cls, req) => facet(parentKey, name, cls).fetch(req),
      abort: async (parentKey, name, reason) => facetsAt(parentKey).abort(name, reason),
      delete: async (parentKey, name) => facetsAt(parentKey).delete(name),
      close: async (parentKey, name) => facetsAt(parentKey).close(name),
    };
    /** The isolated facet ended: so do the facets it started here. */
    const end = async () => {
      at.clear();
      const hosts = [...spawned];
      spawned.clear();
      await Promise.all(
        hosts.map(async (h) => {
          await h.close().catch(() => {});
          parent.forget?.(h);
        }),
      );
    };
    return { hosted, end };
  };
  /** A class of isolated loaded code: the facet's instance and SQLite live in the isolate. */
  const isolated = (
    iso: IsolatedClass,
    cellKey: string,
    idName?: string,
    props?: unknown,
  ): IsolatedFacetTarget => {
    const beneath = hostedBeneath(cellKey);
    const attached = iso.attach?.(cellKey, parent.epoch?.(), idName, {
      format: parent.format,
      removesFacets: !!parent.removeStored,
      ...(props === undefined ? {} : { props }),
      hosted: beneath.hosted,
    });
    const ready = async () => attached;
    // A call after its host closed would start the facet in the isolate again.
    const open = async () => {
      await attached;
      if (parent.closed()) throw new ObjectClosedError(cellKey);
    };
    const end = iso.end;
    // An isolate that ended holds nothing to close.
    const inIsolate = async (op: () => Promise<void>) => {
      await ready().catch(() => {});
      if (!target.broken)
        await op().catch((e) => {
          if (!target.broken) throw e;
        });
      unwatch?.();
      await beneath.end();
    };
    let unwatch: (() => void) | undefined;
    const target: IsolatedFacetTarget = {
      call: async (method, args) => (await open(), iso.call(cellKey, method, args)),
      fetch: async (req) => (await open(), iso.fetch(cellKey, req)),
      // A fresh instance in the isolate: the facets it started here close (they start again on
      // their next use, over their databases), so two hosts never hold one database.
      restart: async () => {
        await ready().catch(() => {});
        await iso.restart(cellKey);
        await beneath.end();
      },
      delete: async () => (await ready(), iso.delete(cellKey)),
      letGo: () => inIsolate(() => (iso.close ? iso.close(cellKey) : iso.restart(cellKey))),
      // Its files go as a facet's of the parent's own class: the isolate closes them first.
      ...(end ? { end: () => inIsolate(() => end(cellKey)) } : {}),
      unwatch: () => unwatch?.(),
    };
    unwatch = iso.ended?.((reason, gone) => {
      target.broken = { reason };
      target.onBroken?.(Promise.all([gone, beneath.end()]));
    });
    return target;
  };
  /**
   * A class of another realm (the host's, in an isolate's runtime): the facet runs there, beneath
   * this object, and its calls go there (`parent.facetsElsewhere`).
   */
  const elsewhere = (name: string, cls: ClassHandle): FacetTarget => {
    const hosted = parent.facetsElsewhere;
    if (!hosted)
      throw new Error(`Facet "${name}": its class belongs to another realm, which cannot run it`);
    return {
      call: (method, args) => hosted.call(parent.cellKey, name, cls, method, args),
      fetch: (req) => hosted.fetch(parent.cellKey, name, cls, req),
      restart: () => hosted.abort(parent.cellKey, name),
      delete: () => hosted.delete(parent.cellKey, name),
      // there, the next call starts it again from its class, as here
      aborted: (reason) => hosted.abort(parent.cellKey, name, reason),
    };
  };

  /** Before facet `name` starts on `next` (an isolated class; `"elsewhere"`: a class of another
   * realm; none: a class of this realm): the host, isolated class or other realm it ran on before
   * closes its database, unless it is the same. */
  const release = async (name: string, next?: IsolatedClass | "elsewhere") => {
    const h = hosts.get(name);
    if (h && next) {
      hosts.delete(name);
      await closeHost(h);
    }
    const prev = isolates.get(name);
    if (prev && prev.iso !== next) {
      isolates.delete(name);
      parent.isolated.delete(prev.target);
      await prev.target.letGo();
    }
    // It ran in another realm, and runs in this one now (or in an isolate): that realm closes its
    // instance and database first (statewalker/cellb.dev#563).
    if (away.has(name) && next !== "elsewhere") {
      await parent.facetsElsewhere?.close(parent.cellKey, name);
      away.delete(name);
    }
  };
  const targetOf = (name: string, start?: () => unknown): Promise<FacetTarget> => {
    let p = running.get(name);
    if (!p) {
      if (!start) return Promise.reject(new Error(`Facet "${name}" is not running`));
      starts.set(name, start);
      p = (async () => {
        await parent.facetsReady;
        await settling.get(name);
        const info = (await start()) as { class: unknown; id?: unknown };
        let cls: DurableObjectClass;
        let env = parent.env;
        let props: unknown;
        let worker: ClassWorker | undefined;
        if (isClassHandle(info.class)) {
          const r = await info.class.resolve();
          if ("isolated" in r) {
            // the database moves to this isolate: a host of this realm, or another isolate's
            // class, lets it go first
            const cellKey = cellKeyOf(name);
            const prev = isolates.get(name);
            await release(name, r.isolated);
            // the same isolated class as before its abort: a fresh instance in that isolate
            if (prev?.iso === r.isolated) await prev.target.restart();
            if (parent.closed()) throw new ObjectClosedError(cellKey);
            if (prev) {
              prev.target.unwatch();
              parent.isolated.delete(prev.target);
            }
            parent.isolatedFacet?.(cellKey);
            const target = isolated(
              r.isolated,
              cellKey,
              // The facet's own `ctx.id` (partyserver's `this.name` reads its name).
              info.id instanceof DurableObjectIdClass ? info.id.name : undefined,
              r.props,
            );
            isolates.set(name, { iso: r.isolated, cellKey, target });
            parent.isolated.add(target);
            // Forgotten once its isolate ended, as a facet its own code reset: a new stub's call
            // starts it again, when nothing holds its database any more.
            if (target.broken) throw target.broken.reason;
            target.onBroken = (gone) => {
              if (running.get(name) === self) running.delete(name);
              settle(name, gone);
            };
            return remember(name, target);
          }
          if ("remote" in r) {
            // it runs in another realm: a host of this realm, or an isolated class, lets its
            // database go first
            await release(name, "elsewhere");
            away.add(name);
            return remember(name, elsewhere(name, r.remote));
          }
          ({ cls, env, props, worker } = r);
        } else cls = info.class as DurableObjectClass;
        const id = info.id instanceof DurableObjectIdClass ? info.id : parent.id;
        await release(name);
        const kept = hosts.get(name);
        if (kept) {
          kept.replaceClass(cls, env, props, worker ?? parent.classWorker());
          return remember(name, local(kept));
        }
        const h = spawn(name, cls, env, id, props, undefined, worker);
        hosts.set(name, h);
        return remember(name, local(h));
      })();
      const self = p;
      self.then(
        (t) => {
          started.add(self);
          // a facet its own code reset is forgotten: a new stub's call starts it again (its
          // start may give another class), as workerd's monitorOnBroken erases it
          if (t.host)
            t.host.onReset = () => {
              if (running.get(name) === self) running.delete(name);
            };
        },
        () => running.delete(name),
      );
      running.set(name, p);
    }
    return p;
  };
  return {
    get(name: string, start: () => unknown) {
      if (new TextEncoder().encode(name).byteLength > 256)
        throw new Error("A facet name has a limit of 256 bytes");
      const gen = generation.get(name)?.n ?? 0;
      const live = () => {
        const g = generation.get(name);
        if (g && g.n !== gen) throw g.reason;
      };
      // The instance of this realm's class the stub's first call reached (workerd's stub of a
      // facet holds it): once its code reset it, the stub's calls fail with what broke it, and a
      // new stub (or one not used yet) reaches the next instance.
      let bound: { h: ObjectHost; resets: number } | undefined;
      // As much for a facet of isolated loaded code, once its isolate ended.
      let boundIsolated: IsolatedFacetTarget | undefined;
      const reach = async () => {
        live();
        if (bound && bound.h.resets !== bound.resets)
          throw crossedError(bound.h.resetCause(bound.resets), bound.h.enhancedErrors, {
            remote: false,
            durableObjectReset: true,
          });
        if (boundIsolated?.broken) throw boundIsolated.broken.reason;
        const p = targetOf(name, start);
        const now = started.has(p);
        const target = await p;
        if (!bound && target.host) bound = { h: target.host, resets: target.host.resets };
        if ("letGo" in target) boundIsolated = target as IsolatedFacetTarget;
        return { target, started: now };
      };
      return asyncStub(
        async (method, args) => {
          const { target, started } = await reach();
          return target.call(method, args, started);
        },
        async (req) => (await reach()).target.fetch(req),
        false,
        parent.redirects,
        // arguments in the caller's mode, results in the facet's: one Worker's, as its class is
        parent.enhancedErrors,
      );
    },
    abort(name: string, reason?: unknown) {
      const n = (generation.get(name)?.n ?? 0) + 1;
      generation.set(name, { n, reason: reason ?? new Error(`Facet "${name}" was aborted`) });
      // The database stays. The facet is forgotten, so the next get() calls its start again,
      // which may give another class (#500), and only then builds an instance: of the new class
      // on the kept host, or in an isolate (the previous one lets the database go first). The
      // old class is not constructed again; its instance is unreachable (old stubs throw).
      const prev = running.get(name);
      running.delete(name);
      if (!prev) return;
      settle(
        name,
        prev.then((t) => t.aborted?.(reason)),
      );
    },
    /**
     * Facet `name`'s next class runs in the realm that started it from here (a class of another
     * realm's, then one of its own): the facet's instance here goes, its stubs throw, and once an
     * abort settled its database closes (the host or isolated class kept for it), so that realm
     * opens it alone.
     */
    async close(name: string) {
      const p = running.get(name);
      if (p) {
        generation.set(name, {
          n: (generation.get(name)?.n ?? 0) + 1,
          reason: new Error(`Facet "${name}" was aborted`),
        });
        running.delete(name);
      }
      await settling.get(name);
      await p?.catch(() => {});
      await release(name, "elsewhere");
      // and the realm it ran in from here, if any
      if (away.has(name)) {
        await parent.facetsElsewhere?.close(parent.cellKey, name);
        away.delete(name);
      }
      last.delete(name);
    },
    async delete(name: string) {
      const p = running.get(name);
      generation.set(name, {
        n: (generation.get(name)?.n ?? 0) + 1,
        reason: new Error(`Facet "${name}" was deleted`),
      });
      await parent.facetsReady;
      await settling.get(name);
      // The running facet, else (aborted since, or its next start failed) the one that still
      // holds its database: its host in this realm, its isolated class, or another realm.
      const target = (await p?.catch(() => undefined)) ?? last.get(name);
      // As workerd: the facet ends (its database and its facets' closed), then their files go,
      // and the next get() starts it afresh on a new database.
      const remove = target?.end || !target ? parent.removeStored?.(cellKeyOf(name)) : undefined;
      if (remove) {
        if (running.get(name) === p) running.delete(name);
        hosts.delete(name);
        const ended = isolates.get(name);
        if (ended) parent.isolated.delete(ended.target);
        isolates.delete(name);
        last.delete(name);
        starts.delete(name);
        await target?.end?.();
        remove();
        return;
      }
      const start = starts.get(name);
      const ended = !!(target as IsolatedFacetTarget | undefined)?.broken;
      if (target) await (ended && start ? await targetOf(name, start) : target).delete();
    },
  };
}

/** The cell's lease is held by another owner (route the request there, or retry later). */
export class CellOwnedElsewhereError extends Error {
  constructor(cellKey: string) {
    super(`Durable Object ${cellKey} is owned by another node`);
    this.name = "CellOwnedElsewhereError";
  }
}

/**
 * The cell's owner is another node, and that node cannot be reached: its process died while its
 * node lease is still live, or the network refused. celld answers the same case with this name
 * and message; the cell moves once the owner's lease expires, so a client may retry.
 */
export class DurableObjectRoutingError extends Error {
  constructor(cellKey: string, options?: { cause?: unknown; ownerGone?: boolean }) {
    super("The Durable Object owner is currently unreachable", options);
    this.name = "DurableObjectRoutingError";
    this.cellKey = cellKey;
    this.ownerGone = options?.ownerGone ?? false;
  }
  readonly cellKey: string;
  /** The owner has no live node record: it left or its lease ran out, so the cell may be free. */
  readonly ownerGone: boolean;
}

/**
 * A facet's path segment: celld's, the first 16 bytes of SHA-256(name) in hex; in workerd's
 * format, the name with every byte but `A-Za-z0-9` written `%XX`. (The bucket names the facet's
 * lane from it as workerd does, `workerdFacetLane`; escaping `-_.~` too keeps the cell's file
 * name, `[^\w.-]` as `_`, one per facet.)
 */
export function facetSegment(name: string, format: StorageFormat = "celld"): string {
  if (format === "workerd") return facetKeySegment(name);
  return bytesToHex(sha256(new TextEncoder().encode(name)).subarray(0, 16));
}
