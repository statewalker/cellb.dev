/**
 * `node:async_hooks` AsyncLocalStorage for browsers (nodejs_compat).
 *
 * In a realm with TC39 AsyncContext (Stage 2; no browser ships it yet), each AsyncLocalStorage
 * is an `AsyncContext.Variable`: the engine carries it through every `await`, as workerd, celld
 * and Node do, and `installAsyncContext()` patches nothing. Code needs no lowering there (lowered
 * code works too). `enterWith()` has no AsyncContext counterpart and throws.
 *
 * Elsewhere this module simulates it:
 *
 * - a context is an immutable frame (store per AsyncLocalStorage); `run()` makes its frame
 *   current for the synchronous part of the call only;
 * - `installAsyncContext()` makes continuations carry the frame that was current when they
 *   were scheduled: `Promise.prototype.then` (so `catch`, `finally` and `await` on a thenable),
 *   `setTimeout`, `setInterval` and `queueMicrotask`;
 * - a native `await` does not call `then`, so code that relies on propagation is compiled with
 *   `async`/`await` lowered to generators (with nodejs_compat, `bundleWorkerForBrowser` does it
 *   with esbuild, an in-browser site with `lowerAwait`): each `await` then goes through
 *   `Promise.prototype.then`.
 *
 * Code that is not lowered (cellb itself) resumes after a native `await` in the root frame: it
 * neither sees nor leaks another event's stores.
 *
 * Without `installAsyncContext()` (code compiled without lowering), `run()` keeps its store set
 * until its promise settles instead: one run at a time sees its store after `await`, concurrent
 * runs share whichever was set last.
 *
 * As workerd's with `bind_asynclocalstorage_snapshot_to_request` (request-bound-async-hooks.ts),
 * a function `snapshot()`, `bind()` or an `AsyncResource` binds in a request runs in that request
 * alone: the I/O context the runtime enters (core/io-context.ts) carries its Worker's flag.
 */
import { type NativeAsyncContext, nativeAsyncContext } from "../core/async-context.js";
import { bindingRequest, checkIoContext, type IoContext } from "../core/io-context.js";
import {
  requestBound,
  resourceOrigin,
  SNAPSHOT_ARGUMENT,
  TrackedStores,
} from "./request-bound-async-hooks.js";

type Frame = ReadonlyMap<AsyncLocalStorage<unknown>, unknown>;

const native = nativeAsyncContext();
type NativeVariable = InstanceType<NativeAsyncContext["Variable"]>;
const variables = new WeakMap<AsyncLocalStorage<unknown>, NativeVariable>();
/** Stores whose `disable()` holds until their next `run()` (native backend). */
const disabled = new WeakSet<AsyncLocalStorage<unknown>>();
const variableOf = (als: AsyncLocalStorage<unknown>, ac: NativeAsyncContext) => {
  let v = variables.get(als);
  if (!v) {
    v = new ac.Variable();
    variables.set(als, v);
  }
  return v;
};

// One state per realm: a browser bundle carries its own copy of this module (node:async_hooks
// bundled in), and its stores must be the frames that cellb's patched `then` restores.
const STATE = Symbol.for("cellb.asyncContext.state");
const realm = globalThis as Record<symbol, unknown>;
if (!realm[STATE]) {
  const root: Frame = new Map();
  realm[STATE] = { root, current: root, propagate: false };
}
const state = realm[STATE] as { root: Frame; current: Frame; propagate: boolean };
const ROOT = state.root;

function runIn<R>(
  frame: Frame,
  fn: (...args: unknown[]) => R,
  thisArg: unknown,
  args: unknown[],
): R {
  const prev = state.current;
  state.current = frame;
  try {
    return fn.apply(thisArg, args);
  } finally {
    state.current = prev;
  }
}

/** `fn` bound to the frame current now. */
// biome-ignore lint/suspicious/noExplicitAny: any function, called with its own arguments
function bindToCurrent<F extends (...args: any[]) => unknown>(fn: F): F {
  const frame = state.current;
  if (frame === ROOT) return fn; // nothing to carry; the callback runs in the root frame anyway
  return function (this: unknown, ...args: unknown[]) {
    return runIn(frame, fn, this, args);
  } as F;
}

/** This module's stores: whether code runs inside one tells an AsyncResource's frame. */
const stores = new TrackedStores();

export class AsyncLocalStorage<T> {
  constructor() {
    stores.add(this);
  }
  getStore(): T | undefined {
    const self = this as AsyncLocalStorage<unknown>;
    if (native) return disabled.has(self) ? undefined : (variableOf(self, native).get() as T);
    return state.current.get(self) as T | undefined;
  }
  run<R>(store: T, fn: (...args: unknown[]) => R, ...args: unknown[]): R {
    if (native) {
      disabled.delete(this as AsyncLocalStorage<unknown>);
      return variableOf(this as AsyncLocalStorage<unknown>, native).run(store, fn, ...args);
    }
    const frame = new Map(state.current).set(this as AsyncLocalStorage<unknown>, store);
    if (state.propagate) return runIn(frame, fn, undefined, args);
    // Without installAsyncContext() (code whose `await` is not lowered): the store stays set
    // until the run's promise settles — right for one run at a time, shared between concurrent
    // ones.
    const prev = state.current;
    state.current = frame;
    let r: R;
    try {
      r = fn(...args);
    } catch (e) {
      state.current = prev;
      throw e;
    }
    if (r instanceof Promise)
      return r.finally(() => {
        state.current = prev;
      }) as R;
    state.current = prev;
    return r;
  }
  /** The store for the rest of the current synchronous part and what it schedules. */
  enterWith(store: T): void {
    if (native)
      throw new Error(
        "AsyncLocalStorage.enterWith() is not available with AsyncContext: use run() instead",
      );
    state.current = new Map(state.current).set(this as AsyncLocalStorage<unknown>, store);
  }
  exit<R>(fn: (...args: unknown[]) => R, ...args: unknown[]): R {
    if (native)
      return variableOf(this as AsyncLocalStorage<unknown>, native).run(undefined, fn, ...args);
    const frame = new Map(state.current);
    frame.delete(this as AsyncLocalStorage<unknown>);
    return runIn(frame, fn, undefined, args);
  }
  disable(): void {
    if (native) {
      disabled.add(this as AsyncLocalStorage<unknown>);
      return;
    }
    if (!state.current.has(this as AsyncLocalStorage<unknown>)) return;
    const frame = new Map(state.current);
    frame.delete(this as AsyncLocalStorage<unknown>);
    state.current = frame;
  }
  /** `fn` bound to the current stores (and, in a request, to that request). */
  // biome-ignore lint/suspicious/noExplicitAny: any function, called with its own arguments
  static bind<F extends (...args: any[]) => unknown>(fn: F): F {
    const origin = bindingRequest();
    const bound = native ? native.Snapshot.wrap(fn) : bindToCurrent(fn);
    return origin ? requestBound(bound, origin) : bound;
  }
  /**
   * Runs a function later in the stores current now (and, in a request, in that request alone,
   * which is checked before the argument, as workerd's).
   */
  static snapshot(): <R>(fn: (...args: unknown[]) => R, ...args: unknown[]) => R {
    const origin = bindingRequest();
    let run: <R>(fn: (...args: unknown[]) => R, args: unknown[]) => R;
    if (native) {
      const snapshot = new native.Snapshot();
      run = (fn, args) => snapshot.run(fn, ...args);
    } else {
      const frame = state.current;
      run = (fn, args) => runIn(frame, fn, undefined, args);
    }
    return (fn, ...args) => {
      checkIoContext(origin);
      if (typeof fn !== "function") throw new TypeError(SNAPSHOT_ARGUMENT);
      return run(fn, args);
    };
  }
}

/**
 * workerd's `AsyncResource` (api/node/async-hooks.c++): the stores current when it is made,
 * restored by `runInAsyncScope()` and in the functions `bind()` returns. Made in a request inside
 * a store (or in a Durable Object's event), it runs in that request alone.
 */
export class AsyncResource {
  #restore: <R>(fn: (...args: unknown[]) => R, thisArg: unknown, args: unknown[]) => R;
  #origin: IoContext | undefined;
  /** `type` and `options` are Node's; workerd ignores both (`triggerAsyncId` is refused there). */
  constructor(_type?: string, _options?: unknown) {
    if (native) {
      const snapshot = new native.Snapshot();
      this.#restore = (fn, thisArg, args) => snapshot.run(() => fn.apply(thisArg, args));
    } else {
      const frame = state.current;
      this.#restore = (fn, thisArg, args) => runIn(frame, fn, thisArg, args);
    }
    this.#origin = resourceOrigin(stores);
  }
  /**
   * Static `AsyncResource.bind(fn, type, thisArg)`: `fn` bound to a new resource made now.
   */
  // biome-ignore lint/suspicious/noExplicitAny: any function, called with its own arguments
  static bind<F extends (...args: any[]) => unknown>(fn: F, type?: string, thisArg?: unknown): F {
    return new AsyncResource(type ?? "AsyncResource").bind(fn, thisArg);
  }
  /**
   * `fn` run in this resource's stores, with `thisArg` (default: the global object, as workerd's)
   * as its receiver; the function has an `asyncResource` property naming this resource.
   */
  // biome-ignore lint/suspicious/noExplicitAny: any function, called with its own arguments
  bind<F extends (...args: any[]) => unknown>(fn: F, thisArg?: unknown): F {
    if (typeof fn !== "function")
      throw new TypeError(
        "Failed to execute 'bind' on 'AsyncResource': parameter 1 is not of type 'Function'.",
      );
    const bound = (...args: unknown[]) => this.runInAsyncScope(fn, thisArg, ...args);
    (bound as unknown as { asyncResource: AsyncResource }).asyncResource = this;
    return bound as unknown as F;
  }
  /** Calls `fn(...args)` in this resource's stores, `thisArg` (default: the global) its receiver. */
  // biome-ignore lint/suspicious/noExplicitAny: Node's signature
  runInAsyncScope<R>(fn: (...args: any[]) => R, thisArg?: unknown, ...args: unknown[]): R {
    checkIoContext(this.#origin);
    return this.#restore(fn, thisArg === undefined ? globalThis : thisArg, args);
  }
  /** workerd has no async ids: 0. */
  asyncId(): number {
    return 0;
  }
  /** workerd has no async ids: 0. */
  triggerAsyncId(): number {
    return 0;
  }
  /** Nothing to destroy (workerd's does nothing either). */
  emitDestroy(): void {}
}

// Worker code reads these names (`constructor.name`), which a host's minifier would change.
for (const [C, name] of [
  [AsyncLocalStorage, "AsyncLocalStorage"],
  [AsyncResource, "AsyncResource"],
] as const)
  Object.defineProperty(C, "name", { value: name });

const INSTALLED = Symbol.for("cellb.asyncContext");

/**
 * Makes continuations carry the current stores, in the realm of `g` (a browser worker that runs
 * Worker code). Idempotent. With AsyncContext the engine carries them: nothing to install.
 */
export function installAsyncContext(g: typeof globalThis = globalThis): void {
  if (native) return;
  const proto = g.Promise.prototype as Promise<unknown> & { [INSTALLED]?: true };
  if (proto[INSTALLED]) return;
  Object.defineProperty(proto, INSTALLED, { value: true });
  state.propagate = true;
  type Callback = ((value: unknown) => unknown) | null | undefined;
  function then(this: Promise<unknown>, onFulfilled?: Callback, onRejected?: Callback) {
    return original.call(
      this,
      typeof onFulfilled === "function" ? bindToCurrent(onFulfilled) : onFulfilled,
      typeof onRejected === "function" ? bindToCurrent(onRejected) : onRejected,
    );
  }
  const original = proto.then;
  // biome-ignore lint/suspicious/noThenProperty: replacing Promise.prototype.then is the point
  Object.defineProperty(proto, "then", { value: then, writable: true, configurable: true });
  const timer = <F extends typeof g.setTimeout | typeof g.setInterval>(schedule: F) =>
    function (this: unknown, handler: unknown, ...rest: unknown[]) {
      const h = typeof handler === "function" ? bindToCurrent(handler as () => unknown) : handler;
      return (schedule as (...a: unknown[]) => unknown).call(this ?? g, h, ...rest);
    } as unknown as F;
  g.setTimeout = timer(g.setTimeout);
  g.setInterval = timer(g.setInterval);
  const queue = g.queueMicrotask;
  g.queueMicrotask = (cb: VoidFunction) => queue.call(g, bindToCurrent(cb));
}

export default { AsyncLocalStorage, AsyncResource, installAsyncContext };
