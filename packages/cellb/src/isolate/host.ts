import {
  type LoadedLimits,
  type LogSink,
  loadedCompat,
  loadedEnhancedErrors,
  type ModuleLoader,
  outboundFetch,
  type WorkerCode,
} from "../bindings/worker-loader.js";
import { FORWARDS_CALLS, ISOLATED, type IsolatedClass, ON_ABORT } from "../core/handles.js";
import { isMemoryLimit, MEMORY_LIMIT_EXCEEDED } from "../core/memory-limit.js";
import type { CellStorage } from "../ports.js";
import {
  bindsAsyncLocalStorageSnapshot,
  dispatchExceptionPolicyOf,
  requestPolicyOf,
} from "../project/compat-flags.js";
import { hostPort, type PortLike } from "./protocol.js";

/**
 * Worker Loader whose code runs in a separate realm per loaded Worker (an isolate). Returns
 * a module facade: each export is an object whose `fetch()` and methods cross the port.
 * Durable Object classes cannot cross (their storage API is synchronous): use an in-realm
 * loader for `getDurableObjectClass` (see `workerLoader(load, { classes })`).
 */
export function isolatedModuleLoader(opts: {
  /**
   * The host's storage, so facets of loaded code are logged and restored like the root's
   * own (celld: one stream per facet under the root, the root's epoch).
   */
  storage?: () => CellStorage | undefined;
  /**
   * Where facets of loaded code keep their SQLite files (Node: the project's data directory),
   * named by the parent's facet key as the project's own facets are. None: temporary files.
   */
  dataDir?: string;
  /**
   * The isolates keep the facets of loaded code in a store of their own (a browser's OPFS pool
   * per loaded Worker), whose files the host cannot remove: a deleted facet is emptied in its
   * isolate instead (`IsolatedClass.delete`), as where the host keeps a log of it.
   */
  ownFacetFiles?: boolean;
  /**
   * `terminate()` may answer once the isolate has ended (a Node worker thread's exit). `ended`
   * answers why once it ended, by itself (out of memory, `process.exit()`, a failed start) or not:
   * `MEMORY_LIMIT_EXCEEDED` when it went over `memoryMb`, its loaded Worker's memory limit (0: none).
   */
  spawn(id: string, memoryMb: number): SpawnedIsolate;
  prepare(id: string, code: WorkerCode): Promise<{ source?: string; url?: string }>;
  /** How long (ms) a spare isolate nothing took stays before it ends (default 1 s). */
  spareIdleMs?: number;
  /** The most spare isolates kept started through a burst of loads (default 4). */
  maxSpares?: number;
  /**
   * The memory limit of a loaded Worker whose loader sets none (Node: the environment's). Set
   * where the isolates apply a limit; absent, no loaded Worker has one.
   */
  defaultMemoryMb?(): number;
  /** What must be done before an isolate can be spawned (Node: the isolate entry, built). */
  ready?(): Promise<unknown>;
}): IsolatedModuleLoader {
  // Every isolate this loader started: `close()` ends them (a project runtime's close does).
  const isolates = new Set<{ terminate(): void | Promise<unknown>; goAway?(): Promise<unknown> }>();
  // Isolates started ahead (#460): booting one (a Node worker thread importing the isolate entry)
  // takes about 50 ms, which a new loaded Worker would otherwise wait for. The first load starts
  // none ahead of it; each load takes the oldest spare (the likeliest to have booted) and starts
  // others behind it. Loads one after another (an engine loading its Workers: a burst, each load
  // within `spareIdleMs` of the one before) keep one more spare per load of the burst, up to
  // `maxSpares` (#463): with a single spare, every other load of a burst waited for its boot.
  // A spare nothing takes within `spareIdleMs` ends, so an idle loader holds no thread of its
  // own; `close()` ends the spares too.
  const spareIdleMs = opts.spareIdleMs ?? 1_000;
  const maxSpares = opts.maxSpares ?? 4;
  /** Spares started behind a load, or by warm(), until a burst asks for more. */
  const SPARES = 2;
  type Spare = { isolate: ReturnType<typeof opts.spawn>; timer: ReturnType<typeof setTimeout> };
  /** The spares of one memory limit: an isolate is started with its own. */
  type Pool = { spares: Spare[]; burst: number; lastTake: number };
  const pools = new Map<number, Pool>();
  const poolOf = (memoryMb: number): Pool => {
    let pool = pools.get(memoryMb);
    if (!pool) {
      pool = { spares: [], burst: 0, lastTake: Number.NEGATIVE_INFINITY };
      pools.set(memoryMb, pool);
    }
    return pool;
  };
  let closed = false;
  const takeSpare = ({ spares }: Pool) => {
    const taken = spares.shift();
    if (taken) clearTimeout(taken.timer);
    return taken?.isolate;
  };
  const startSpares = (id: string, memoryMb: number, count: number) => {
    const { spares } = poolOf(memoryMb);
    while (!closed && spares.length < count) {
      const spare: Spare = {
        isolate: opts.spawn(id, memoryMb),
        timer: setTimeout(() => {
          const at = spares.indexOf(spare);
          if (at >= 0) void spares.splice(at, 1)[0].isolate.terminate();
        }, spareIdleMs),
      };
      // A spare's timer never keeps the process alive (Node; a browser's has no unref).
      (spare.timer as { unref?(): void }).unref?.();
      spares.push(spare);
      // One that ended by itself is no spare: the next load must not take it.
      void spare.isolate.ended?.then(() => {
        clearTimeout(spare.timer);
        const at = spares.indexOf(spare);
        if (at >= 0) spares.splice(at, 1);
      });
    }
  };
  const takeIsolate = (id: string, memoryMb: number) => {
    const pool = poolOf(memoryMb);
    const now = performance.now();
    pool.burst = now - pool.lastTake <= spareIdleMs ? pool.burst + 1 : 1;
    pool.lastTake = now;
    const isolate = takeSpare(pool) ?? opts.spawn(id, memoryMb);
    startSpares(id, memoryMb, Math.min(maxSpares, Math.max(SPARES, pool.burst + 1)));
    return isolate;
  };
  const memoryLimit = (limits?: LoadedLimits) =>
    opts.defaultMemoryMb ? (limits?.memoryMb ?? opts.defaultMemoryMb()) : 0;
  const load = async (
    id: string,
    code: WorkerCode,
    logs?: LogSink,
    signal?: AbortSignal,
    limits?: LoadedLimits,
  ) => {
    const memoryMb = memoryLimit(limits);
    // The env crosses as any call does: bindings and other stubs by reference.
    const env: Record<string, unknown> = { ...code.env };
    // The loaded code's global fetch(): blocked in the isolate, or sent back here to the Fetcher.
    const fetcher = outboundFetch(code);
    // The loaded code's date and flags: a Fetcher it calls, its loader's (here) or its own (its
    // `ctx.exports`), reads them, as workerd's Fetcher does in the calling isolate
    // (statewalker/cellb.dev#609).
    const requests = requestPolicyOf(loadedCompat(code));
    const outbound = code.globalOutbound === null ? "blocked" : fetcher ? "fetcher" : undefined;
    // Disposed before its isolate starts: none starts (the listener below sees later aborts).
    signal?.throwIfAborted();
    const where = await opts.prepare(id, code);
    signal?.throwIfAborted();
    const isolate = takeIsolate(id, memoryMb);
    const running: { terminate(): void | Promise<unknown>; goAway?(): Promise<unknown> } = {
      terminate: () => isolate.terminate(),
    };
    isolates.add(running);
    type WhenEnded = (reason: unknown, gone: Promise<unknown>) => void;
    const onEnded = new Set<WhenEnded>();
    /** Why it ended, and when its thread is gone (its facets' files closed). */
    let aborted: { reason: unknown; gone: Promise<unknown> } | undefined;
    const ended = (reason: unknown, gone: Promise<unknown>) => {
      aborted = { reason, gone };
      const told = [...onEnded];
      onEnded.clear();
      for (const f of told) f(reason, gone);
    };
    // The loaded code called `abortIsolate()`: calls in flight and later ones reject with
    // workerd's error, the isolate ends, and the loader forgets this module.
    const abort = (m: { reason: string; reference: string }) => {
      if (!isolates.delete(running)) return;
      const reason = new Error(`internal error; reference = ${m.reference}`);
      console.error(`cellb: loaded Worker "${id}" aborted its isolate: ${m.reason}`);
      ended(
        reason,
        close(reason).finally(() => isolate.terminate()),
      );
    };
    // Over its memory limit (seen here, or in the isolate at the end of a call): the thread ends at
    // once, and the calls in flight and later ones reject with workerd's error.
    const overMemory = () => {
      if (!isolates.delete(running)) return;
      const reason = new Error(MEMORY_LIMIT_EXCEEDED);
      console.error(`cellb: loaded Worker "${id}" ended: over its memory limit (${memoryMb} MiB)`);
      const gone = Promise.resolve(isolate.terminate());
      void closePort?.(reason);
      ended(reason, gone);
    };
    // Its handle was disposed (`signal` aborted), loaded or still loading: the thread (or
    // Dedicated Worker) ends at once, so code that never yields stops too, at the top level as
    // in a method; then the calls in flight, the load among them, reject.
    let closePort: ((reason: unknown) => Promise<void>) | undefined;
    const end = () => {
      if (!isolates.delete(running)) return;
      const gone = Promise.resolve(isolate.terminate());
      void closePort?.(signal!.reason);
      ended(signal!.reason, gone);
    };
    signal?.addEventListener("abort", end, { once: true });
    // It ended by itself (statewalker/cellb.dev#686), loaded or still loading: nothing answers
    // its calls in flight any more, so they reject, and the loader forgets this module.
    void isolate.ended?.then((why) => {
      if (isMemoryLimit(why)) return overMemory();
      if (!isolates.delete(running)) return;
      const reason = new Error(`loaded Worker "${id}" ended: ${why.message}`, { cause: why });
      console.error(`cellb: ${reason.message}`);
      void closePort?.(reason);
      ended(reason, Promise.resolve());
    });
    const { call, fetch, close } = await hostPort(
      isolate.port,
      async (m) => {
        if (m.type === "abort") return abort(m);
        if (m.type === "overMemory") return overMemory();
        if (m.type === "durable") {
          const st = opts.storage?.() ?? {};
          if (m.op === "load") return st.backup?.load?.(m.cellKey);
          if (m.op === "committed" && st.durability) {
            const info = m.info;
            const token = info.image;
            await st.durability.committed(m.cellKey, {
              ...info,
              image:
                typeof token === "number"
                  ? () => call<Uint8Array | undefined>({ type: "image", token })
                  : token,
            });
          }
          return;
        }
        if (m.type === "log") {
          logs?.(m.level, m.args);
          (console as any)[m.level](...m.args);
        }
      },
      fetcher,
      { requests },
    );
    closePort = close;
    if (aborted) {
      const { reason } = aborted as { reason: unknown };
      void close(reason);
      throw reason;
    }
    // Before it ends, the isolate tells its sockets' clients it is going away (1001): their
    // frames go straight to the isolate (protocol.ts), so only it can.
    running.goAway = () => call({ type: "goAway" });
    const exports = await call<Record<string, string>>({
      type: "load",
      ...where,
      ...(opts.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
      env,
      outbound,
      // How errors cross the loaded code's own JS RPC (its compatibility date and flags).
      enhancedErrors: loadedEnhancedErrors(code),
      // …and its listeners' exceptions and the requests its AsyncLocalStorage functions are
      // bound to (statewalker/cellb.dev#600).
      dispatchExceptions: dispatchExceptionPolicyOf(loadedCompat(code)),
      bindsAsyncLocalStorage: bindsAsyncLocalStorageSnapshot(loadedCompat(code)),
      requests,
      memoryMb,
    });
    const facade = (name: string) =>
      new Proxy(
        {},
        {
          get(_t, prop) {
            // The isolate's own stub checks each call as workerd does (entrypointStub).
            if (prop === FORWARDS_CALLS) return true;
            if (prop === "then" || typeof prop === "symbol") return undefined;
            // Called as a plain-object entrypoint (entrypointStub): `ctx` comes last, after `env`
            // (the isolate has its own); its props cross with the call.
            if (prop === "fetch")
              return (req: Request, _env: unknown, ctx?: { props?: unknown }) =>
                fetch({ name, props: ctx?.props }, req);
            return (...args: unknown[]) => {
              const ctx = args.pop() as { props?: unknown };
              args.pop();
              return call({ type: "call", name, method: prop, args, props: ctx.props });
            };
          },
        },
      );
    const module: Record<string | symbol, unknown> = Object.fromEntries(
      Object.keys(exports).map((k) => [k, facade(k)]),
    );
    // At once if it ended already: while its code was evaluated, say.
    const whenEnded = (f: WhenEnded) => {
      if (aborted) f(aborted.reason, aborted.gone);
      else onEnded.add(f);
      return () => void onEnded.delete(f);
    };
    // Durable Object classes of the loaded code run in the isolate too (facets).
    // one object per class: a facet that starts again on the same class knows its isolate (#500)
    const isolatedClasses = new Map<string, IsolatedClass>();
    const isolatedClass = (className: string): IsolatedClass => ({
      fetch: (cellKey, req) => fetch({ className, cellKey }, req),
      call: (cellKey, method, args) =>
        call({ type: "object", op: "call", className, cellKey, method, args }),
      restart: (cellKey) => call({ type: "object", op: "restart", className, cellKey }),
      close: (cellKey) => call({ type: "object", op: "close", className, cellKey }),
      delete: (cellKey) => call({ type: "object", op: "delete", className, cellKey }),
      ended: whenEnded,
      // Ended for good before the host removes the facet's files: only where the host keeps them.
      ...(opts.ownFacetFiles
        ? {}
        : { end: (cellKey: string) => call({ type: "object", op: "end", className, cellKey }) }),
      attach: (cellKey, epoch, idName, options) =>
        call({
          type: "object",
          op: "attach",
          className,
          cellKey,
          epoch,
          idName,
          format: options?.format,
          removesFacets: options?.removesFacets,
          // Cross as any call's arguments do: stubs and class handles by reference.
          props: options?.props,
          hosted: options?.hosted,
        }),
    });
    module[ISOLATED] = (className: string): IsolatedClass => {
      let c = isolatedClasses.get(className);
      if (!c) {
        c = isolatedClass(className);
        isolatedClasses.set(className, c);
      }
      return c;
    };
    module[ON_ABORT] = whenEnded;
    return module as Record<string, unknown>;
  };
  return Object.assign(load, {
    limitsMemory: !!opts.defaultMemoryMb,
    /**
     * Starts spare isolates now, before any load (a project with Worker Loaders, as it loads):
     * its first loaded Workers then do not wait for one to boot. `limits`: of the first loader.
     */
    warm(limits?: LoadedLimits): void {
      if (closed || pools.size) return;
      void Promise.resolve(opts.ready?.())
        .then(() => {
          if (!pools.size) startSpares("spare", memoryLimit(limits), SPARES);
        })
        .catch(() => {}); // the first load reports what failed
    },
    close(): Promise<void> {
      closed = true;
      const unused = [...pools.values()].flatMap(({ spares }) =>
        spares.splice(0).map((spare) => {
          clearTimeout(spare.timer);
          return spare.isolate;
        }),
      );
      const ending = [...isolates];
      isolates.clear();
      // Each isolate closes its sockets (1001), within a second; then it ends.
      return Promise.all(
        ending.map(async (isolate) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            isolate.goAway?.().catch(() => {}),
            new Promise((r) => {
              timer = setTimeout(r, 1_000);
            }),
          ]);
          clearTimeout(timer);
          // Answers once the isolate has ended: its facets' files are closed, so the caller may
          // delete their directory (a fragment removed with its data, #438).
          await isolate.terminate();
        }),
      ).then(async () => {
        await Promise.all(unused.map((isolate) => isolate.terminate()));
      });
    },
  });
}

/** An isolate a loader started (`isolatedModuleLoader`'s `spawn`). */
export interface SpawnedIsolate {
  port: PortLike;
  terminate(): void | Promise<unknown>;
  ended?: Promise<Error>;
}

/** A Worker Loader's module loader whose isolates end with `close()`. */
export type IsolatedModuleLoader = ModuleLoader & {
  warm(limits?: LoadedLimits): void;
  close(): Promise<void>;
  /** Whether the isolates apply `LoadedLimits.memoryMb`. */
  limitsMemory: boolean;
};
