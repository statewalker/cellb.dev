/**
 * workerd's `bind_asynclocalstorage_snapshot_to_request` (api/node/async-hooks.c++, on from
 * compatibility date 2025-06-16): a function that `AsyncLocalStorage.snapshot()` or
 * `AsyncLocalStorage.bind()` returns inside a request runs in that request alone, and throws
 * workerd's Error in another one (a stateless event, or another Durable Object instance:
 * core/io-context.ts). An `AsyncResource` is bound so too, when it was made in an async frame:
 * inside an `AsyncLocalStorage` store, or in a Durable Object's event, whose frame workerd always
 * sets; one made in a stateless request outside every store runs anywhere, as workerd's root frame
 * holds no request's state. Made outside a request (a module's top level), all of them run
 * anywhere.
 *
 * `requestBoundAsyncHooks` gives Worker code Node's own module so (node-project.ts substitutes it
 * for `node:async_hooks` with the flag); the browser polyfill (async_hooks.ts) binds its own.
 */
import { bindingRequest, checkIoContext, type IoContext } from "../core/io-context.js";

/** workerd's TypeError for a snapshot called with something else than a function. */
export const SNAPSHOT_ARGUMENT = "The first argument must be a function";

interface Store {
  getStore(): unknown;
}

/** The AsyncLocalStorage instances of one module, to tell whether any holds a store now. */
export class TrackedStores {
  #refs = new Set<WeakRef<Store>>();
  #limit = 64;

  add(store: Store): void {
    this.#refs.add(new WeakRef(store));
    if (this.#refs.size <= this.#limit) return;
    for (const ref of this.#refs) if (!ref.deref()) this.#refs.delete(ref);
    this.#limit = Math.max(64, this.#refs.size * 2);
  }

  /** Whether code runs inside a store of one of them now (an async frame of workerd's). */
  anySet(): boolean {
    for (const ref of this.#refs) {
      const store = ref.deref();
      if (!store) this.#refs.delete(ref);
      else if (store.getStore() !== undefined) return true;
    }
    return false;
  }
}

/**
 * The request an AsyncResource made now is bound to, as workerd's constructor captures it: only
 * in an async frame (a store of `stores` set, or a Durable Object's event).
 */
export function resourceOrigin(stores: TrackedStores): IoContext | undefined {
  const origin = bindingRequest();
  if (!origin) return undefined;
  return origin.actor || stores.anySet() ? origin : undefined;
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

/**
 * Node's `node:async_hooks` with workerd's binding: its `AsyncLocalStorage` and `AsyncResource`
 * subclassed (instances of the real classes still), the rest as it is.
 */
export function requestBoundAsyncHooks(hooks: Hooks): {
  AsyncLocalStorage: Hooks["AsyncLocalStorage"];
  AsyncResource: Hooks["AsyncResource"];
} {
  const BaseStorage = hooks.AsyncLocalStorage;
  const BaseResource = hooks.AsyncResource;
  const stores = new TrackedStores();
  class AsyncLocalStorage<T> extends BaseStorage<T> {
    // biome-ignore lint/suspicious/noExplicitAny: Node's own options, passed on
    constructor(...args: any[]) {
      // biome-ignore lint/suspicious/noExplicitAny: Node's own options, passed on
      super(...(args as [any]));
      stores.add(this);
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
      const origin = resourceOrigin(stores);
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
