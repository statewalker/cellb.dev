import {
  bindCaches,
  type CacheBinding,
  cacheServiceOf,
  createCacheBinding,
} from "../bindings/cache.js";

/** `env` and `exports` of `cloudflare:workers` for one project's Worker code. */
export interface WorkerScope {
  readonly env: Record<string, unknown>;
  readonly exports: Record<string, unknown>;
  /**
   * Where the Worker's `caches` are kept (bindings/cache.ts): nowhere yet, refusing I/O as at
   * global scope, until the scope is bound; then its runtime's cache service, or none (`No Cache
   * was configured`). Each copy of CellB the Worker's code imports makes `caches` over it.
   */
  readonly cacheBinding: CacheBinding;
  /**
   * `waitUntil` of `cloudflare:workers`: the promise runs in the runtime's background (until its
   * `drain()`); before the scope is bound to a runtime, it just runs.
   */
  readonly waitUntil: (p: Promise<unknown>) => void;
  /**
   * The Worker's code runs at global scope, as workerd's while no request's I/O context is
   * current (io/io-context.h): from the scope's making until it is bound once the module ran,
   * which a host does once the microtasks the module queued ran too (`afterMicrotasks`). Its
   * `fetch()` and `connect()` are refused then (core/io-context.ts `refuseAtGlobalScope`), as
   * its Cache API's I/O is (the cache binding).
   */
  readonly atGlobalScope: boolean;
  /**
   * Points both at the runtime's own objects (the ones `fetch` and `ctx.exports` see), and the
   * cache binding at its cache service, which ends the global scope. `evaluating`: the module
   * is still to be evaluated, so the code stays at global scope.
   */
  bind(
    runtime: {
      env: Record<string, unknown>;
      exports: Record<string, unknown>;
      waitUntil?: (p: Promise<unknown>) => void;
    },
    evaluating?: boolean,
  ): void;
}

/**
 * A scope whose `env` serves `vars` until it is bound to a runtime: the code reads `env` while
 * its module is evaluated, before the runtime that builds the bindings exists.
 */
export function workerScope(vars: Record<string, unknown> = {}): WorkerScope {
  let env: Record<string, unknown> = { ...vars };
  let exports: Record<string, unknown> = {};
  let background: ((p: Promise<unknown>) => void) | undefined;
  let atGlobalScope = true;
  const cacheBinding = createCacheBinding();
  const forward = (target: () => Record<string, unknown>) =>
    new Proxy({} as Record<string, unknown>, {
      get: (_, k) => Reflect.get(target(), k),
      set: (_, k, v) => Reflect.set(target(), k, v),
      has: (_, k) => Reflect.has(target(), k),
      deleteProperty: (_, k) => Reflect.deleteProperty(target(), k),
      ownKeys: () => Reflect.ownKeys(target()),
      getOwnPropertyDescriptor: (_, k) => {
        const d = Reflect.getOwnPropertyDescriptor(target(), k);
        return d && { ...d, configurable: true };
      },
    });
  return {
    env: forward(() => env),
    exports: forward(() => exports),
    cacheBinding,
    get atGlobalScope() {
      return atGlobalScope;
    },
    waitUntil: (p) => {
      if (background) background(p);
      else void Promise.resolve(p).catch(() => {}); // a rejection is the code's own, unreported
    },
    bind(runtime, evaluating = false) {
      env = runtime.env;
      exports = runtime.exports;
      background = runtime.waitUntil ?? background;
      if (evaluating) return;
      bindCaches(cacheBinding, cacheServiceOf(runtime));
      atGlobalScope = false;
    },
  };
}

/** The host's timer, as this module found it (Worker code's may be another). */
const hostSetTimeout = globalThis.setTimeout;

/**
 * Resolves a macrotask later, once the microtasks queued so far, and those they queue, have run:
 * what a Worker's module queues while it is evaluated runs at its global scope, as workerd drains
 * them before the Worker serves anything.
 */
export function afterMicrotasks(): Promise<void> {
  return new Promise((resolve) => hostSetTimeout(resolve, 0));
}

/**
 * The scope of the Worker a loaded Worker's isolate runs, made on first use. It is
 * `globalThis.__cellsProjectScope`, which the realm's `cloudflare:workers` reads, as a browser
 * project's bundle reads its own (`PROJECT_WORKERS_MODULE_SHIM`).
 */
export function realmWorkerScope(): WorkerScope {
  const g = globalThis as { __cellsProjectScope?: WorkerScope };
  g.__cellsProjectScope ??= workerScope();
  return g.__cellsProjectScope;
}
