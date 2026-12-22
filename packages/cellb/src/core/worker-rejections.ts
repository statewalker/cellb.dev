/**
 * Unhandled rejections of Worker code, on Node: the Worker's, not the host process's.
 *
 * On workerd and celld a promise the Worker leaves rejected is the Worker's affair: workerd logs
 * it, celld ignores it, and neither stops anything. On Node the Worker runs in the host's
 * process, so such a rejection reached the process's own `unhandledRejection` listeners (a test
 * runner reports it as an error; Node's default ends the process). Each Worker event now runs in
 * a scope that names its runtime, and a rejection raised in that scope goes to the runtime's
 * handler instead: Node calls `unhandledRejection` listeners in the async context of the
 * rejected promise, so the scope is found there.
 *
 * The scope also holds the Worker's global event target (workerd's `addEventListener` on the
 * global scope, workers-globals.ts): an unhandled rejection is dispatched there first as an
 * `unhandledrejection` event, and reaches the handler only when no listener called
 * `preventDefault()`, as workerd logs it only then; a rejection handled later is dispatched as
 * `rejectionhandled`.
 *
 * Browsers need none of this: a Worker runs in a worker of its own there, whose global scope
 * dispatches both events itself.
 */

/**
 * What a scope needs of the Worker's listener exceptions: core/dispatch-exceptions.ts's
 * `WorkerDispatch` (not imported, as that module imports `reportUncaught` from here).
 */
export interface GlobalDispatch {
  /** The Worker's global scope as an event target (its global `addEventListener`). */
  readonly global: EventTarget;
  /** Dispatches `event` at the global as the runtime does (`WorkerDispatch.dispatchFromRuntime`). */
  dispatchFromRuntime(event: Event, policy?: "report" | "propagate"): boolean;
}

/** Receives a Worker's unhandled rejection. */
export type RejectionHandler = (reason: unknown, promise: Promise<unknown>) => void;

/** Runs `fn` in a scope whose unhandled rejections go to `handler`. */
export type RejectionScope = <R>(fn: () => R) => R;

interface Als<T> {
  run<R>(store: T, fn: () => R): R;
  getStore(): T | undefined;
}

type NodeProcess = {
  getBuiltinModule?(id: string): unknown;
  emit: (event: string | symbol, ...args: unknown[]) => boolean;
  stderr?: { write(s: string): unknown };
};

const KEY = Symbol.for("cellb.workerRejections");

/** What a scope routes a rejection to: the Worker's global events, then its handler. */
export interface RejectionStore {
  handler: RejectionHandler;
  /** The Worker's global scope as an event target (`addEventListener` of Worker code). */
  events: EventTarget;
  /**
   * The Worker's listener exceptions (core/dispatch-exceptions.ts), whose global is `events`:
   * the event targets Worker code creates in this scope are this Worker's.
   */
  dispatch?: GlobalDispatch;
}

/**
 * The runtime's dispatch of `event` at the Worker's global: as workerd dispatches
 * `unhandledrejection` and `rejectionhandled` (whatever `spec_compliant_dispatch_exceptions`
 * says), a listener's exception ends the dispatch and is logged, never thrown into the host.
 */
function dispatchAtGlobal(store: RejectionStore, event: Event): void {
  if (store.dispatch) store.dispatch.dispatchFromRuntime(event, "propagate");
  else store.events.dispatchEvent(event);
}

/** workerd's PromiseRejectionEvent: cancelable, with the promise and its reason. */
class PromiseRejectionEvent extends Event {
  readonly promise: Promise<unknown>;
  readonly reason: unknown;
  constructor(type: string, init: { promise: Promise<unknown>; reason: unknown }) {
    super(type, { cancelable: true });
    this.promise = init.promise;
    this.reason = init.reason;
  }
}

/** The scope store, installed once per process (its `process.emit` hook routes by it). */
function install(): Als<RejectionStore> | undefined {
  const g = globalThis as { process?: NodeProcess } & Record<symbol, unknown>;
  if (g[KEY]) return g[KEY] as Als<RejectionStore>;
  const proc = g.process;
  const hooks = proc?.getBuiltinModule?.("node:async_hooks") as
    | { AsyncLocalStorage: new <T>() => Als<T> }
    | undefined;
  if (!proc || !hooks) return undefined;
  const scope = new hooks.AsyncLocalStorage<RejectionStore>();
  // The Workers' rejections reported so far: one handled later is the same Worker's affair.
  const reported = new WeakMap<Promise<unknown>, { store: RejectionStore; reason: unknown }>();
  const emit = proc.emit;
  // `unhandledRejection` is emitted, not dispatched another way: a Worker's goes to its runtime
  // and no further; everything else reaches the process's listeners as before.
  proc.emit = function (this: unknown, event: string | symbol, ...args: unknown[]) {
    if (event === "unhandledRejection") {
      const store = scope.getStore();
      if (store) {
        const [reason, promise] = args as [unknown, Promise<unknown>];
        reported.set(promise, { store, reason });
        const ev = new PromiseRejectionEvent("unhandledrejection", { promise, reason });
        dispatchAtGlobal(store, ev);
        if (!ev.defaultPrevented) store.handler(reason, promise);
        return true;
      }
    }
    if (event === "rejectionHandled") {
      const promise = args[0] as Promise<unknown>;
      const r = reported.get(promise);
      if (r) {
        reported.delete(promise);
        const ev = new PromiseRejectionEvent("rejectionhandled", { promise, reason: r.reason });
        dispatchAtGlobal(r.store, ev);
        return true;
      }
    }
    return emit.call(this, event, ...args);
  };
  g[KEY] = scope;
  return scope;
}

/** The default handler: one line on the host's stderr, outside the Worker's own console. */
export function reportToStderr(name: string): RejectionHandler {
  return (reason) => {
    const err = reason as { stack?: string };
    const text = typeof err?.stack === "string" ? err.stack : String(reason);
    const out = (globalThis as { process?: NodeProcess }).process?.stderr;
    out?.write(`[cellb] ${name}: unhandled rejection in Worker code: ${text}\n`);
  };
}

/**
 * An exception that failed a Worker's request, as workerd serve logs it ("Uncaught …"): one
 * line on the host's stderr, outside the Worker's own console (Node; elsewhere the console's).
 */
export function reportUncaught(name: string, error: unknown): void {
  const err = error as { stack?: string };
  const text = `[cellb] ${name}: Uncaught ${typeof err?.stack === "string" ? err.stack : String(error)}\n`;
  const out = (globalThis as { process?: NodeProcess }).process?.stderr;
  if (out) out.write(text);
  else console.error(text.trimEnd());
}

/**
 * A scope routing unhandled rejections to the Worker's global event target (`dispatch`'s, else
 * one of its own), then to `handler` (on Node; elsewhere `fn` runs as is).
 */
export function rejectionScope(
  handler: RejectionHandler,
  dispatch?: GlobalDispatch,
): RejectionScope {
  const scope = install();
  const store: RejectionStore = {
    handler,
    events: dispatch?.global ?? new EventTarget(),
    dispatch,
  };
  return scope ? (fn) => scope.run(store, fn) : (fn) => fn();
}
