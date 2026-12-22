/**
 * workerd's I/O context (io/io-context.h), as far as CellB can tell: the request code runs for.
 * A stateless Worker event (a fetch, a scheduled or a queue event) runs in one of its own; the
 * events of a Durable Object instance all run in the instance's, from its constructor on, as a
 * workerd actor keeps one IoContext while it lives. A module's top level runs in none.
 *
 * It follows async context: Node's AsyncLocalStorage, a browser's AsyncContext, else the
 * node:async_hooks polyfill's frames (node-compat/async_hooks.ts), which carry it through the
 * awaits of lowered code. Where none of those reaches (a browser realm without the polyfill
 * installed, code that is not lowered) it is known while code runs synchronously in it, and
 * unknown after a native `await` or in a callback scheduled from there: `currentIoContext()` is
 * then undefined as at a top level.
 *
 * One per realm: the copy of this module a Worker bundle carries (with the polyfill) reads the
 * contexts that the host's copy enters.
 */
import { asyncSlot } from "./async-context.js";

/** One request's I/O context: an identity, and what workerd's IoContext tells its code. */
export interface IoContext {
  /** A Durable Object instance's: workerd runs an actor's events in an async frame of their own. */
  readonly actor: boolean;
  /**
   * Its Worker's `bind_asynclocalstorage_snapshot_to_request`: a function bound in this context
   * by `AsyncLocalStorage.snapshot()`, `bind()` or an `AsyncResource` runs in it alone.
   */
  readonly bindsAsyncLocalStorage: boolean;
}

interface Contexts {
  current(): IoContext | undefined;
  run<R>(context: IoContext | undefined, fn: () => R): R;
}

const REALM_KEY = Symbol.for("cellb.ioContext");
/** The polyfill's frames (node-compat/async_hooks.ts): a context is kept there under REALM_KEY. */
const POLYFILL_STATE = Symbol.for("cellb.asyncContext.state");
type PolyfillState = { current: ReadonlyMap<unknown, unknown>; propagate: boolean };

function contexts(): Contexts {
  const realm = globalThis as Record<symbol, Contexts | undefined>;
  const known = realm[REALM_KEY];
  if (known) return known;
  const slot = asyncSlot("cellb.io-context");
  const polyfill = () => {
    const s = (globalThis as Record<symbol, PolyfillState | undefined>)[POLYFILL_STATE];
    return s?.propagate ? s : undefined;
  };
  // Where nothing carries it across awaits (no polyfill installed: code that is not lowered, as a
  // browser isolate's code sent as modules), the context is still known while `run`'s function
  // runs synchronously, and unknown after (a continuation runs once that function returned):
  // kept apart from the polyfill's frames, whose stores such a realm keeps until a run settles.
  let synchronous: IoContext | undefined;
  const made: Contexts = slot
    ? { current: () => slot.get() as IoContext | undefined, run: (v, fn) => slot.run(v, fn) }
    : {
        // The polyfill may be installed after this loads (installAsyncContext): asked each time.
        current: () => {
          const s = polyfill();
          return s ? (s.current.get(REALM_KEY) as IoContext | undefined) : synchronous;
        },
        run(v, fn) {
          const s = polyfill();
          if (!s) {
            const prev = synchronous;
            synchronous = v;
            try {
              return fn();
            } finally {
              synchronous = prev;
            }
          }
          const prev = s.current;
          s.current = new Map(prev).set(REALM_KEY, v);
          try {
            return fn();
          } finally {
            s.current = prev;
          }
        },
      };
  Object.defineProperty(realm, REALM_KEY, { value: made });
  return made;
}

/** A new I/O context: a stateless event's, or (`actor`) a Durable Object instance's. */
export function newIoContext(init: {
  actor: boolean;
  bindsAsyncLocalStorage?: boolean;
}): IoContext {
  return { actor: init.actor, bindsAsyncLocalStorage: init.bindsAsyncLocalStorage === true };
}

/** The I/O context code runs in now, where CellB can tell (undefined: none, or unknown). */
export function currentIoContext(): IoContext | undefined {
  return contexts().current();
}

/** Runs `fn` in `context` (undefined: in no known one, as code CellB cannot place). */
export function inIoContext<R>(context: IoContext | undefined, fn: () => R): R {
  return contexts().run(context, fn);
}

/** Each Durable Object's storage → the I/O context of its instance now (object-host.ts). */
const byStorage = new WeakMap<object, IoContext>();

/** Records the I/O context of the instance `storage` belongs to now. */
export function setIoContextOf(storage: object, context: IoContext): void {
  byStorage.set(storage, context);
}

/** The I/O context of the Durable Object instance whose storage is `storage`. */
export function ioContextOf(storage: object): IoContext | undefined {
  return byStorage.get(storage);
}

/**
 * workerd's error for what needs a request's I/O context while none is current: at global scope,
 * while a Worker's module is evaluated and the microtasks it queued run (io/io-context.h,
 * `IoContext::current()`).
 */
export const GLOBAL_SCOPE_MESSAGE =
  "Disallowed operation called within global scope. Asynchronous I/O (ex: fetch() or connect()), setting a timeout, and generating random values are not allowed within global scope. To fix this error, perform this operation within a handler. https://developers.cloudflare.com/workers/runtime-apis/handlers/";

/** Tells whether a Worker's code runs at global scope now (its WorkerScope, worker-scope.ts). */
export interface GlobalScopeState {
  readonly atGlobalScope: boolean;
}

/**
 * Throws workerd's Error where the Worker `state` tells of runs at global scope: where workerd's
 * operation asks for the current I/O context first (`fetch()`, `connect()`).
 */
export function refuseAtGlobalScope(state: GlobalScopeState | undefined): void {
  if (state?.atGlobalScope) throw new Error(GLOBAL_SCOPE_MESSAGE);
}

/**
 * workerd's message for a function bound in one request and called in another
 * (api/node/async-hooks.c++, validateIoContext).
 */
export const OTHER_REQUEST_MESSAGE =
  "Cannot call this AsyncLocalStorage bound function outside of the request in which it was created.";

/**
 * workerd's getIoContextId(): the request a function bound now belongs to, when its Worker has
 * `bind_asynclocalstorage_snapshot_to_request`; none at a top level (it runs anywhere).
 */
export function bindingRequest(): IoContext | undefined {
  const now = currentIoContext();
  return now?.bindsAsyncLocalStorage ? now : undefined;
}

/**
 * workerd's validateIoContext(): a function bound in `origin` runs in that request alone, and
 * throws workerd's Error in another one. Where CellB cannot tell the request (an unknown
 * context), it runs.
 */
export function checkIoContext(origin: IoContext | undefined): void {
  if (origin === undefined) return;
  const now = currentIoContext();
  if (now !== undefined && now !== origin) throw new Error(OTHER_REQUEST_MESSAGE);
}
