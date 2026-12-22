/**
 * workerd's `bind_asynclocalstorage_snapshot_to_request` (api/node/async-hooks.c++, on from
 * compatibility date 2025-06-16): a function that `AsyncLocalStorage.snapshot()` or
 * `AsyncLocalStorage.bind()` returns inside a request runs in that request alone, and throws
 * workerd's Error in another one (a stateless event, or another Durable Object instance:
 * core/io-context.ts). An `AsyncResource` is bound so too, when it was made in an async frame:
 * inside an `AsyncLocalStorage` run (of any store, `undefined` and `exit()` too), or in a Durable
 * Object's event, whose frame workerd always sets; one made in a stateless request outside every
 * run runs anywhere, as workerd's root frame holds no request's state. Made outside a request (a module's top level), all of them run
 * anywhere.
 *
 * `workerAsyncHooks` gives Worker code Node's own module so (node-project.ts substitutes it for
 * `node:async_hooks`), and with workerd's methods whatever the flag; the browser polyfill
 * (async_hooks.ts) does the same with its own.
 */
import { bindingRequest, checkIoContext, type IoContext } from "../core/io-context.js";

/** workerd's TypeError for a snapshot called with something else than a function. */
export const SNAPSHOT_ARGUMENT = "The first argument must be a function";

/**
 * workerd's errors for the methods its AsyncLocalStorage does not implement (async-hooks.h):
 * `enterWith()` and `disable()` throw, on every host.
 */
export function notImplemented(method: "enterWith" | "disable"): Error {
  return new Error(`asyncLocalStorage.${method}() is not implemented`);
}

/**
 * The request an AsyncResource made now is bound to, as workerd's constructor captures it: only
 * in an async frame (`inFrame`: inside an `AsyncLocalStorage` run of any store, `undefined` too,
 * or what restores one; or in a Durable Object's event).
 */
export function resourceOrigin(inFrame: () => boolean): IoContext | undefined {
  const origin = bindingRequest();
  if (!origin) return undefined;
  return origin.actor || inFrame() ? origin : undefined;
}

/** `fn` checked to run in `origin` alone (workerd's validator), keeping its `length`. */
// biome-ignore lint/suspicious/noExplicitAny: any function, called with its own arguments
export function requestBound<F extends (...args: any[]) => unknown>(fn: F, origin: IoContext): F {
  const run = function (this: unknown, ...args: unknown[]) {
    checkIoContext(origin);
    return Reflect.apply(fn, this, args);
  };
  Object.defineProperty(run, "length", { value: fn.length, configurable: true });
  return run as F;
}

type Hooks = typeof import("node:async_hooks");

/** The classes `requestBoundAsyncHooks` gives for `node:async_hooks`. */
interface BoundClasses {
  AsyncLocalStorage: Hooks["AsyncLocalStorage"];
  AsyncResource: Hooks["AsyncResource"];
}

/** What `workerAsyncHooks` gives for `node:async_hooks`. */
export interface WorkerAsyncHooks extends BoundClasses {
  /**
   * The module's exports with those classes: its default export, and what
   * `process.getBuiltinModule("node:async_hooks")` gives, as on workerd.
   */
  module: Record<string, unknown>;
}

/**
 * By Node's class, then by flag: the module's importers and `getBuiltinModule` share them, kept
 * on the realm, which a bundle's copy of this module shares.
 */
const MADE = Symbol.for("cellb.workerAsyncHooks");
const realm = globalThis as Record<symbol, WeakMap<object, Map<boolean, WorkerAsyncHooks>>>;
realm[MADE] ??= new WeakMap();
const made = realm[MADE];

/**
 * Node's `node:async_hooks` as workerd's for Worker code: its `AsyncLocalStorage` with workerd's
 * methods (`enterWith()` and `disable()` throw, `exit()` is `run(undefined)`), and with
 * `bindToRequest` (bind_asynclocalstorage_snapshot_to_request) its binding, `AsyncResource`
 * too; subclassed, so instances of the real classes still. The same for one Node module (its
 * namespace or its exports) and flag.
 */
export function workerAsyncHooks(hooks: Hooks, bindToRequest: boolean): WorkerAsyncHooks {
  let byFlag = made.get(hooks.AsyncLocalStorage);
  if (!byFlag) {
    byFlag = new Map();
    made.set(hooks.AsyncLocalStorage, byFlag);
  }
  const known = byFlag.get(bindToRequest);
  if (known) return known;
  const classes = bindToRequest ? requestBoundAsyncHooks(hooks) : workerdMethods(hooks);
  const exports = (hooks as { default?: object }).default ?? hooks;
  const own = { ...classes, module: { ...exports, ...classes } };
  byFlag.set(bindToRequest, own);
  return own;
}

/** Node's AsyncLocalStorage with workerd's methods (async-hooks.h, async-hooks.c++). */
function withWorkerdMethods(Base: Hooks["AsyncLocalStorage"]): Hooks["AsyncLocalStorage"] {
  class AsyncLocalStorage<T> extends Base<T> {
    // Node 24's run() (over AsyncContextFrame) enters the store with enterWith() and enters the
    // prior one again once its callback is done: those two calls are the base class's own.
    #inRun = false;

    override run<R, TArgs extends unknown[]>(
      store: T,
      callback: (...args: TArgs) => R,
      ...args: TArgs
    ): R {
      this.#inRun = true;
      try {
        return super.run(
          store,
          (...a: TArgs) => {
            this.#inRun = false;
            try {
              return callback(...a);
            } finally {
              this.#inRun = true;
            }
          },
          ...args,
        );
      } finally {
        this.#inRun = false;
      }
    }

    override enterWith(store: T): void {
      if (!this.#inRun) throw notImplemented("enterWith");
      this.#inRun = false;
      super.enterWith(store);
    }

    override disable(): never {
      throw notImplemented("disable");
    }

    // workerd's: a run with no store (Node's own calls disable()).
    override exit<R, TArgs extends unknown[]>(callback: (...args: TArgs) => R, ...args: TArgs): R {
      return this.run(undefined as T, callback, ...args);
    }
  }
  return AsyncLocalStorage as unknown as Hooks["AsyncLocalStorage"];
}

function workerdMethods(hooks: Hooks): BoundClasses {
  const AsyncLocalStorage = withWorkerdMethods(hooks.AsyncLocalStorage);
  Object.defineProperty(AsyncLocalStorage, "name", { value: "AsyncLocalStorage" });
  return { AsyncLocalStorage, AsyncResource: hooks.AsyncResource };
}

/**
 * Node's `node:async_hooks` with workerd's binding: its `AsyncLocalStorage` and `AsyncResource`
 * subclassed (instances of the real classes still), the rest as it is.
 */
export function requestBoundAsyncHooks(hooks: Hooks): BoundClasses {
  const BaseStorage = withWorkerdMethods(hooks.AsyncLocalStorage);
  const BaseResource = hooks.AsyncResource;
  // Set inside every run: workerd's async frame, which a run of `undefined` (and `exit()`) makes
  // too, carried across awaits and restored by snapshots and resources as Node carries stores.
  const frame = new hooks.AsyncLocalStorage<true>();
  const inFrame = () => frame.getStore() === true;
  class AsyncLocalStorage<T> extends BaseStorage<T> {
    override run<R, TArgs extends unknown[]>(
      store: T,
      callback: (...args: TArgs) => R,
      ...args: TArgs
    ): R {
      return frame.run(true, () => super.run(store, callback, ...args));
    }

    // biome-ignore lint/suspicious/noExplicitAny: any function, called with its own arguments
    static override bind<F extends (...args: any[]) => any>(fn: F): F {
      const origin = bindingRequest();
      const bound = BaseStorage.bind(fn);
      return origin ? requestBound(bound, origin) : bound;
    }

    static override snapshot(): <R, A extends unknown[]>(fn: (...args: A) => R, ...args: A) => R {
      const origin = bindingRequest();
      const run = BaseStorage.snapshot();
      if (!origin) return run;
      return function (this: unknown, fn: unknown, ...args: unknown[]) {
        checkIoContext(origin);
        if (typeof fn !== "function") throw new TypeError(SNAPSHOT_ARGUMENT);
        return Reflect.apply(run, this, [fn, ...args]);
      } as never;
    }
  }
  // A resource checks where it runs in runInAsyncScope(), which Node's bind() calls too.
  const origins = new WeakMap<object, IoContext>();
  class AsyncResource extends BaseResource {
    // biome-ignore lint/suspicious/noExplicitAny: Node's own arguments, passed on
    constructor(...args: any[]) {
      // biome-ignore lint/suspicious/noExplicitAny: Node's own arguments, passed on
      super(...(args as [any]));
      const origin = resourceOrigin(inFrame);
      if (origin) origins.set(this, origin);
    }

    override runInAsyncScope<This, Result>(
      // biome-ignore lint/suspicious/noExplicitAny: Node's signature
      fn: (this: This, ...args: any[]) => Result,
      thisArg?: This,
      // biome-ignore lint/suspicious/noExplicitAny: Node's signature
      ...args: any[]
    ): Result {
      checkIoContext(origins.get(this));
      return super.runInAsyncScope(fn, thisArg, ...args);
    }

    /** Node's binds a resource of the base class: this one's is checked. */
    // biome-ignore lint/suspicious/noExplicitAny: any function, called with its own arguments
    static override bind<Func extends (this: ThisArg, ...args: any[]) => any, ThisArg>(
      fn: Func,
      type?: string,
      thisArg?: ThisArg,
    ) {
      // Node's own takes the receiver too (its types leave it out).
      const resource = new AsyncResource(type || fn?.name || "bound-anonymous-fn");
      return (resource.bind as (f: Func, t?: ThisArg) => Func).call(resource, fn, thisArg);
    }
  }
  for (const [C, name] of [
    [AsyncLocalStorage, "AsyncLocalStorage"],
    [AsyncResource, "AsyncResource"],
  ] as const)
    Object.defineProperty(C, "name", { value: name });
  return {
    AsyncLocalStorage: AsyncLocalStorage as unknown as Hooks["AsyncLocalStorage"],
    AsyncResource: AsyncResource as unknown as Hooks["AsyncResource"],
  };
}
