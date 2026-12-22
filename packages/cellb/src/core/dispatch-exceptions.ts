/**
 * An exception thrown by an event listener of Worker code, as workerd deals with it
 * (`spec_compliant_dispatch_exceptions`, statewalker/cellb.dev#274).
 *
 * workerd (src/workerd/api/basics.c++, `EventTarget::dispatchEventImpl`) dispatches an event
 * under one of two policies. With the flag (on from compatibility date 2026-09-15) it reports:
 * each listener's exception is reported as the Worker's global scope reports an error (an
 * `error` ErrorEvent dispatched at the global, then the log: global-scope.c++,
 * `ServiceWorkerGlobalScope::reportError`) and the other listeners still run. Without it the
 * exception propagates: the first one ends the dispatch and flows out of it, out of
 * `dispatchEvent()`, out of `controller.abort()`, into a WebSocket's read loop.
 *
 * Node's EventTarget rethrows a listener's exception as an uncaught exception of the process,
 * which on Node is the host's and ends it; Chromium's reports it and goes on. So the event
 * targets Worker code reaches are guarded: every listener it adds is wrapped, and the wrapper
 * catches what the listener throws and deals with it under the policy of the Worker:
 *
 * - its own classes (`EventTarget`, `AbortController`, `AbortSignal`, `MessageChannel`,
 *   `workerEventGlobals`) and its global scope's `addEventListener`, `dispatchEvent` and
 *   `reportError`;
 * - CellB's WebSocket ends and client sockets (ws/server.ts), whose read loop reacts to a
 *   listener's exception as workerd's (`dispatchInternally`).
 *
 * A listener added by the host's own code (Node's internals: undici following a signal for a
 * `fetch()`) is not the Worker's and is never wrapped, so it runs whatever a Worker's listener
 * threw, as workerd's native abort algorithms do. The Worker an event target belongs to is the
 * one whose code created it (`currentWorkerDispatch`: the scope of the Worker event running now
 * on Node, the realm's Worker in a browser), else the bundle's own.
 */
import { WorkersAbortController, WorkersAbortSignal } from "../ws/workers-abort.js";
import { logRuntimeWarning } from "./runtime-warnings.js";
import { reportUncaught } from "./worker-rejections.js";

/** What workerd does with a listener's exception: report it and go on, or let it propagate. */
export type DispatchExceptionPolicy = "report" | "propagate";

/** One Worker's view of its listeners' exceptions. */
export interface WorkerDispatch {
  /** `report` with `spec_compliant_dispatch_exceptions`, else `propagate`. */
  readonly policy: DispatchExceptionPolicy;
  /** The Worker's global scope as an event target (its global `addEventListener`). */
  readonly global: EventTarget;
  /**
   * workerd's ServiceWorkerGlobalScope::reportError: a non-cancelable `error` ErrorEvent at the
   * global, then the log. Under `propagate`, an `error` listener's exception propagates out of it.
   */
  reportError(error: unknown): void;
  /** An exception nothing else takes, as workerd logs it ("Uncaught …"). */
  logUncaught(error: unknown): void;
  /**
   * Dispatches `event` at the global as the runtime does (an `unhandledrejection`): a listener's
   * exception never reaches the caller; `policy` (default the Worker's) decides whether the others
   * still run, and one that ends the dispatch is logged.
   */
  dispatchFromRuntime(event: Event, policy?: DispatchExceptionPolicy): boolean;
}

type Listener = EventListenerOrEventListenerObject;
type AddMethod = (this: EventTarget, type: string, listener: unknown, options?: unknown) => void;
type RemoveMethod = AddMethod;
type DispatchMethod = (this: EventTarget, event: Event) => boolean;

/** How a guarded target reaches the listener list underneath: the host's, or what it had before. */
interface Base {
  add(target: EventTarget, type: string, listener: unknown, options?: unknown): void;
  remove(target: EventTarget, type: string, listener: unknown, options?: unknown): void;
  dispatch(target: EventTarget, event: Event): boolean;
}

/** What a guarded target does on top of the listener wrapping. */
interface GuardOptions {
  /**
   * Node: listeners added from Node's own code (undici's for `fetch()` and `Request`) stay
   * unwrapped, and a dispatch from it is the runtime's (an undici client socket's events).
   */
  hostInternals?: boolean;
  /**
   * After a dispatch the runtime made (no caller to throw to) in which a listener threw: what
   * the target does with the first exception (a MessagePort's follow-up event). Default: under
   * `propagate`, the exception is logged.
   */
  afterRuntimeDispatch?(target: EventTarget, event: Event, frame: Frame): void;
  /**
   * Whether the platform's dispatches on the target (its trusted events; on Node with
   * `hostInternals`, those Node's own code makes) are dropped now: a client socket its listener
   * failed, which workerd dispatches nothing more to.
   */
  dropsPlatformDispatches?(target: EventTarget): boolean;
}

const HostEventTarget = globalThis.EventTarget;
const HOST: Base = {
  add: (t, type, l, o) =>
    HostEventTarget.prototype.addEventListener.call(t, type, l as Listener, o as never),
  remove: (t, type, l, o) =>
    HostEventTarget.prototype.removeEventListener.call(t, type, l as Listener, o as never),
  dispatch: (t, e) => HostEventTarget.prototype.dispatchEvent.call(t, e),
};

/**
 * Names `value` explicitly: a host that bundles CellB with a minifier (a site's Vite build)
 * renames classes and functions, and Worker code reads these names (test/p274-minified-names).
 */
function named<T extends object>(value: T, name: string): T {
  Object.defineProperty(value, "name", { value: name, configurable: true });
  return value;
}

/** The ErrorEvent of the host (browsers), or one of the same shape (Node 22 has none). */
export const ErrorEventClass: new (
  type: string,
  init?: { message?: string; error?: unknown; filename?: string; lineno?: number; colno?: number },
) => Event & { readonly message: string; readonly error: unknown } =
  (globalThis as unknown as { ErrorEvent?: never }).ErrorEvent ??
  named(
    class ErrorEvent extends Event {
      readonly message: string;
      readonly filename: string;
      readonly lineno: number;
      readonly colno: number;
      readonly error: unknown;
      constructor(
        type: string,
        init: {
          message?: string;
          error?: unknown;
          filename?: string;
          lineno?: number;
          colno?: number;
        } & EventInit = {},
      ) {
        super(type, init);
        this.message = init.message ?? "";
        this.filename = init.filename ?? "";
        this.lineno = init.lineno ?? 0;
        this.colno = init.colno ?? 0;
        this.error = init.error;
      }
    },
    "ErrorEvent",
  );

/**
 * V8's message for an uncaught exception, as workerd's `error` events carry it
 * (`v8::Exception::CreateMessage(...)->Get()`): "Uncaught Error: boom", "Uncaught 42",
 * "Uncaught #<Object>".
 */
export function uncaughtMessage(error: unknown): string {
  return `Uncaught ${noSideEffectsToString(error)}`;
}

function noSideEffectsToString(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "symbol") return v.toString();
  if (typeof v === "function") return Function.prototype.toString.call(v);
  if (typeof v !== "object" || v === null) return String(v);
  if (v instanceof Error) {
    try {
      return Error.prototype.toString.call(v);
    } catch {
      return "Error";
    }
  }
  let ctor: unknown;
  try {
    const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(v) ?? {}, "constructor");
    ctor = d && "value" in d ? d.value : undefined;
  } catch {}
  const name = typeof ctor === "function" && ctor.name ? ctor.name : "Object";
  return `#<${name}>`;
}

/**
 * One dispatch's state: whether a listener's exception ended it, and the first exception. The
 * dispatches of one `controller.abort()` (the signal's and its dependents') share one.
 */
export class Frame {
  stopped = false;
  error?: { value: unknown };
  readonly dispatch: WorkerDispatch;
  readonly policy: DispatchExceptionPolicy;
  /** An `error` event of the global itself: what its listeners throw is logged, not reported. */
  readonly logs: boolean;
  // No parameter properties: a shard thread runs this file through Node's type stripping.
  constructor(dispatch: WorkerDispatch, policy: DispatchExceptionPolicy, logs = false) {
    this.dispatch = dispatch;
    this.policy = policy;
    this.logs = logs;
  }
  /** A listener threw `e`: reported (and the dispatch goes on), or the dispatch ends. */
  caught(e: unknown): void {
    if (!this.error) this.error = { value: e };
    if (this.policy === "propagate") this.stopped = true;
    else if (this.logs) this.dispatch.logUncaught(e);
    else this.dispatch.reportError(e);
  }
}

/** The events workerd dispatches at the global under `propagate`, whatever the flag says. */
const REJECTION_EVENTS = new Set(["unhandledrejection", "rejectionhandled"]);

/** Each event being dispatched by a guarded target, and its frame. */
const frames = new WeakMap<Event, Frame>();
/** The events a guarded `dispatchEvent()` dispatches now. */
const dispatching = new WeakSet<Event>();
/** How many guarded listeners run now, one inside another. */
let depth = 0;

/**
 * A dispatch CellB itself makes on a guarded target (a WebSocket's message, an abort), whose
 * caller takes the first exception: `dispatchEvent` calls at the same listener depth join it.
 */
interface Ambient {
  /** The target whose internal dispatches these are; none: every trusted `abort` event. */
  target?: EventTarget;
  depth: number;
  policy?: DispatchExceptionPolicy;
  /** A frame all these dispatches share (an abort's). */
  frame?: Frame;
  /** The events the platform dispatched in it (their frames go with it). */
  joined?: Event[];
  first?: { value: unknown };
  dispatch?: WorkerDispatch;
}
const ambients: Ambient[] = [];

function ambientFor(target: EventTarget, event: Event): Ambient | undefined {
  const a = ambients[ambients.length - 1];
  if (!a || a.depth !== depth) return undefined;
  if (!a.target) return event.type === "abort" && event.isTrusted ? a : undefined;
  return a.target === target ? a : undefined;
}

/** The Worker each guarded target belongs to (the one whose code created it). */
const owners = new WeakMap<object, WorkerDispatch>();
/** Each guarded target's wrappers, by capture and type, then by listener. */
const wrappers = new WeakMap<object, Map<string, Map<unknown, Wrapper>>>();
/** What a guarded target does on top of the wrapping. */
const targetOptions = new WeakMap<object, GuardOptions>();

type Wrapper = (this: unknown, event: Event) => undefined;

const REJECTIONS = Symbol.for("cellb.workerRejections");
const REALM = Symbol.for("cellb.realmWorkerDispatch");

/**
 * The Worker whose event runs now: on Node, the one whose runtime scope the code runs in
 * (core/worker-rejections.ts); in a browser realm, the realm's (`setRealmWorkerDispatch`).
 */
export function currentWorkerDispatch(): WorkerDispatch | undefined {
  const g = globalThis as Record<symbol, unknown>;
  const scope = g[REJECTIONS] as
    | { getStore(): { dispatch?: WorkerDispatch } | undefined }
    | undefined;
  return scope?.getStore()?.dispatch ?? (g[REALM] as WorkerDispatch | undefined);
}

/** Makes `dispatch` the Worker of this realm (a browser realm runs one project's code). */
export function setRealmWorkerDispatch(dispatch: WorkerDispatch): void {
  Object.defineProperty(globalThis, REALM, { value: dispatch, configurable: true, writable: true });
}

let fallback: WorkerDispatch | undefined;
/** The Worker of a target no Worker's code created: reported, on the host's log. */
function hostDispatch(): WorkerDispatch {
  fallback ??= workerDispatch();
  return fallback;
}

/**
 * An exception of Worker code that no listener and no caller takes (a timer callback's): logged
 * as that Worker's uncaught exception (`currentWorkerDispatch`'s, else on the host's log), as
 * workerd's IoContext::run logs it and goes on (statewalker/cellb.dev#594).
 */
export function logWorkerUncaught(error: unknown): void {
  (currentWorkerDispatch() ?? hostDispatch()).logUncaught(error);
}

function dispatchOf(target: object): WorkerDispatch {
  return owners.get(target) ?? currentWorkerDispatch() ?? hostDispatch();
}

/** The Worker a guarded target's listeners' exceptions go to. */
export const workerDispatchOf: (target: object) => WorkerDispatch = dispatchOf;

/** The Worker whose code made `target` (`adoptTarget`), if one did. */
export function workerDispatchThatMade(target: object): WorkerDispatch | undefined {
  return owners.get(target);
}

/** Marks `target` as created by the Worker of `dispatch` (its exceptions are that Worker's). */
export function adoptTarget(target: object, dispatch = currentWorkerDispatch()): void {
  if (dispatch && !owners.has(target)) owners.set(target, dispatch);
}

const onNode =
  typeof (globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node ===
  "string";

/** Whether the code calling the guarded method is Node's own (`node:internal/…`). */
function calledFromNodeInternals(): boolean {
  if (!onNode) return false;
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 4;
  const stack = new Error().stack ?? "";
  Error.stackTraceLimit = limit;
  // [0] "Error", [1] this function, [2] the guarded method, [3] its caller.
  const caller = stack.split("\n")[3] ?? "";
  return /\(node:|^\s*at node:/.test(caller);
}

/** Node marks its internal listeners with symbol options (kResistStopPropagation, kWeakHandler). */
const hasSymbolOptions = (options: unknown) =>
  typeof options === "object" &&
  options !== null &&
  Object.getOwnPropertySymbols(options).length > 0;

function callListener(listener: unknown, thisArg: unknown, event: Event): unknown {
  if (typeof listener === "function") return listener.call(thisArg, event);
  const handle = (listener as { handleEvent?: unknown }).handleEvent;
  if (typeof handle !== "function") throw new TypeError("'handleEvent' is not a function");
  return handle.call(listener, event);
}

/** The frame of an event a guarded target's listener runs for. */
function frameOf(event: Event, target: EventTarget): Frame {
  const known = frames.get(event);
  if (known) return known;
  // Dispatched without a guarded dispatchEvent(): by the platform itself (Chromium's events,
  // Node's MessagePort), or inside a CellB dispatch that shares one frame (an abort's).
  const a = ambientFor(target, event);
  if (a?.frame) {
    frames.set(event, a.frame);
    a.joined?.push(event);
    return a.frame;
  }
  const d = dispatchOf(target);
  // The global's own events (a browser realm's): an uncaught exception's `error` event, whose
  // listeners' exceptions are logged (HTML's error reporting mode), and the rejection events.
  const atGlobal = d.global === target;
  const frame = new Frame(
    d,
    atGlobal && REJECTION_EVENTS.has(event.type) ? "propagate" : d.policy,
    atGlobal && event.type === "error",
  );
  frames.set(event, frame);
  // The platform's dispatch has run every listener once the event's phase is back to NONE: on
  // Node by the next microtask, in a browser (which runs microtasks between listeners) by the
  // next task.
  const settle = () => {
    if (event.eventPhase !== 0) {
      setTimeout(settle, 0);
      return;
    }
    if (frames.get(event) === frame) frames.delete(event);
    if (frame.error) afterRuntimeDispatch(target, event, frame);
  };
  queueMicrotask(settle);
  return frame;
}

function afterRuntimeDispatch(target: EventTarget, event: Event, frame: Frame): void {
  const after = targetOptions.get(target)?.afterRuntimeDispatch;
  if (after) after(target, event, frame);
  else if (frame.policy === "propagate" && frame.error)
    frame.dispatch.logUncaught(frame.error.value);
}

function forget(target: object, key: string, listener: unknown, wrapper: Wrapper): void {
  const byListener = wrappers.get(target)?.get(key);
  if (byListener?.get(listener) === wrapper) byListener.delete(listener);
}

/**
 * Node 22's EventTarget takes an event as no longer being dispatched once its first listener
 * returns: the next ones read a null `currentTarget`, `eventPhase` 0 and an empty
 * `composedPath()`. workerd's (and a browser's) keep them for every listener. Node's flag, where
 * the host's events have it.
 */
const BEING_DISPATCHED = Object.getOwnPropertySymbols(new Event("cellb")).find(
  (s) => s.description === "kIsBeingDispatched",
);

/** The realm's own Promise, whatever Worker code puts in its place. */
const NativePromise = Promise;

/** The targets whose listener returned a value: workerd warns once per EventTarget. */
const warnedReturn = new WeakSet<object>();

/**
 * workerd's warning when a listener returns a value other than a boolean (`null` too), which it
 * ignores (api/basics.c++ dispatchEventImpl: once per target, to the inspector's console;
 * statewalker/cellb.dev#601).
 */
function warnOnReturn(target: object, value: unknown): void {
  if (warnedReturn.has(target)) return;
  warnedReturn.add(target);
  logRuntimeWarning(
    value instanceof NativePromise
      ? "An event handler returned a promise that will be ignored. Event handlers should not have a return value and should not be async functions."
      : `An event handler returned a value of type "${typeof value}" that will be ignored. Event handlers should not have a return value.`,
  );
}

/**
 * Runs one listener of `event` (`call`) at `target` in `frame`: what it throws is the frame's.
 */
function invokeListener(frame: Frame, event: Event, target: object, call: () => unknown): void {
  // A listener runs only while the host dispatches the event (Node clears the flag after it).
  if (BEING_DISPATCHED) (event as unknown as Record<symbol, unknown>)[BEING_DISPATCHED] = true;
  depth++;
  try {
    const value = call();
    // workerd: a listener returning true cancels the event, as preventDefault() does.
    if (value === true) event.preventDefault();
    else if (value !== undefined && typeof value !== "boolean") warnOnReturn(target, value);
  } catch (e) {
    frame.caught(e);
  } finally {
    depth--;
  }
}

function newWrapper(target: EventTarget, key: string, listener: unknown, once: boolean): Wrapper {
  const wrapper: Wrapper = function (this: unknown, event: Event) {
    if (once) forget(target, key, listener, wrapper);
    const frame = frameOf(event, target);
    if (frame.stopped) return undefined;
    invokeListener(frame, event, target, () => callListener(listener, this, event));
    // Never a promise: Node would turn an async listener's rejection into an uncaught exception.
    return undefined;
  };
  return wrapper;
}

/**
 * The types whose `on<type>` is an event handler attribute of an object (a target's, or its
 * prototype's for its instances): HTML's, in its place among the listeners, which workerd keeps
 * for a WebSocket's, an AbortSignal's and a MessagePort's.
 */
const attributeTypes = new WeakMap<object, Set<string>>();

/** Records `types` as event handler attributes of `on` (`attributeTypes`). */
function addAttributeTypes(on: object, types: readonly string[]): void {
  if (!types.length) return;
  const known = attributeTypes.get(on) ?? new Set<string>();
  for (const type of types) known.add(type);
  attributeTypes.set(on, known);
}

const nativeCode = /\{\s*\[native code\]\s*\}\s*$/;

/**
 * Whether `on<type>` of `from` is an event handler attribute, which its own listener calls: one
 * of CellB's (`attributeTypes`), or the host's own accessor (a browser global's `onerror`).
 */
function hasHandlerAttribute(from: object, type: string): boolean {
  const name = `on${type}`;
  for (let o: object | null = from; o; o = Object.getPrototypeOf(o)) {
    if (attributeTypes.get(o)?.has(type)) return true;
    const d = Object.getOwnPropertyDescriptor(o, name);
    if (d)
      return (
        typeof d.get === "function" && nativeCode.test(Function.prototype.toString.call(d.get))
      );
  }
  return false;
}

/** The Worker's global object, whose `on<type>` properties its global scope's dispatches call. */
const handlerObjects = new WeakMap<EventTarget, object>();
/** The guarded targets' `on<type>` slot listeners, by type (`ensureHandlerSlot`). */
const handlerSlots = new WeakMap<object, Set<string>>();
/** The `on<type>` value a dispatch read before its listeners ran (null: not a function). */
const readHandlers = new WeakMap<Event, unknown>();

/**
 * workerd's `on<type>` handler of any event target (api/basics.c++, dispatchEventImpl): the
 * target's `on<type>` property, unless an event handler attribute, called after the capturing
 * listeners and before the others. Its slot is a listener of the target's registered before any
 * listener that does not capture (a host runs those in order, after the capturing ones).
 */
function ensureHandlerSlot(base: Base, target: EventTarget, type: string): void {
  let types = handlerSlots.get(target);
  if (types?.has(type)) return;
  if (hasHandlerAttribute(handlerObjects.get(target) ?? target, type)) return;
  if (!types) {
    types = new Set();
    handlerSlots.set(target, types);
  }
  types.add(type);
  base.add(target, type, (event: Event) => {
    const from = handlerObjects.get(target) ?? target;
    // Read before the listeners ran (readHandler), else now (the platform's dispatch).
    const fn = readHandlers.has(event)
      ? readHandlers.get(event)
      : hasHandlerAttribute(from, type)
        ? undefined
        : (from as Record<string, unknown>)[`on${type}`];
    if (typeof fn !== "function") return undefined;
    const frame = frameOf(event, target);
    if (frame.stopped) return undefined;
    // workerd calls it with the global as `this`, and the event alone.
    invokeListener(frame, event, target, () => fn.call(globalThis, event));
    return undefined;
  });
}

/**
 * Before `target` dispatches `event`: its `on<type>` handler, read as workerd reads it, once and
 * before any listener runs (a value set by one waits for the next dispatch). The dispatch forgets
 * it when it ends (`readHandlers.delete`).
 */
function readHandler(base: Base, target: EventTarget, event: Event): void {
  const from = handlerObjects.get(target) ?? target;
  if (hasHandlerAttribute(from, event.type)) return;
  ensureHandlerSlot(base, target, event.type);
  const v = (from as Record<string, unknown>)[`on${event.type}`];
  readHandlers.set(event, typeof v === "function" ? v : null);
}

/** The guarded `addEventListener`/`removeEventListener`/`dispatchEvent` over `base`. */
function guardedMethods(base: Base): {
  addEventListener: AddMethod;
  removeEventListener: RemoveMethod;
  dispatchEvent: DispatchMethod;
} {
  return {
    addEventListener(type, listener, options) {
      const internal =
        targetOptions.get(this)?.hostInternals &&
        (hasSymbolOptions(options) || calledFromNodeInternals());
      if (
        internal ||
        typeof type === "symbol" ||
        (typeof listener !== "function" && (typeof listener !== "object" || listener === null))
      )
        return base.add(this, type, listener, options);
      const capture =
        typeof options === "boolean" ? options : !!(options as { capture?: unknown })?.capture;
      const key = `${capture ? 1 : 0}${String(type)}`;
      let byKey = wrappers.get(this);
      if (!byKey) {
        byKey = new Map();
        wrappers.set(this, byKey);
      }
      let byListener = byKey.get(key);
      if (!byListener) {
        byListener = new Map();
        byKey.set(key, byListener);
      }
      // workerd's `on<type>` handler runs before the listeners that do not capture.
      if (!capture) ensureHandlerSlot(base, this, type);
      let wrapper = byListener.get(listener);
      if (!wrapper) {
        const o = typeof options === "object" && options !== null ? options : {};
        const once = !!(o as { once?: unknown }).once;
        wrapper = newWrapper(this, key, listener, once);
        byListener.set(listener, wrapper);
        // A listener the `signal` option removes is forgotten with it.
        const signal = (o as { signal?: unknown }).signal;
        if (signal instanceof AbortSignal && !signal.aborted) {
          const w = wrapper;
          HOST.add(signal, "abort", () => forget(this, key, listener, w), { once: true });
        }
      }
      base.add(this, type, wrapper, options);
    },
    removeEventListener(type, listener, options) {
      const capture =
        typeof options === "boolean" ? options : !!(options as { capture?: unknown })?.capture;
      const key = `${capture ? 1 : 0}${String(type)}`;
      const byListener = typeof type === "symbol" ? undefined : wrappers.get(this)?.get(key);
      const wrapper = byListener?.get(listener);
      if (wrapper) byListener?.delete(listener);
      base.remove(this, type, wrapper ?? listener, options);
    },
    dispatchEvent(event) {
      // Not an event, or one being dispatched: the host's own TypeError or InvalidStateError.
      if (!(event instanceof Event) || dispatching.has(event)) return base.dispatch(this, event);
      const options = targetOptions.get(this);
      if (
        options?.dropsPlatformDispatches?.(this) &&
        (event.isTrusted || (!!options.hostInternals && calledFromNodeInternals()))
      )
        return !event.defaultPrevented;
      const a = ambientFor(this, event);
      const d = a?.dispatch ?? dispatchOf(this);
      const frame = a?.frame ?? new Frame(d, a?.policy ?? d.policy);
      // A dispatch the platform or CellB makes has nobody to throw to; Worker code's does.
      const fromRuntime =
        !!a ||
        event.isTrusted ||
        (!!targetOptions.get(this)?.hostInternals && calledFromNodeInternals());
      frames.set(event, frame);
      dispatching.add(event);
      let result: boolean;
      try {
        readHandler(base, this, event);
        result = base.dispatch(this, event);
      } finally {
        dispatching.delete(event);
        readHandlers.delete(event);
        if (frames.get(event) === frame) frames.delete(event);
      }
      if (frame.error) {
        if (a) a.first ??= frame.error;
        else if (!fromRuntime) {
          if (frame.policy === "propagate") throw frame.error.value;
        } else afterRuntimeDispatch(this, event, frame);
      }
      return result;
    },
  };
}

/** The methods of a target guarded on its own: they go to the host's EventTarget. */
const hostGuarded = guardedMethods(HOST);

/**
 * Defines the guarded methods on `proto` over those of its prototype (a class of CellB's), and
 * `handlers`' attributes (`on<type>`, `defineHandlers`).
 */
export function guardPrototype(
  proto: object,
  options: GuardOptions & {
    handlers?: readonly string[];
    /** Event handler attributes the class defines itself (`on<type>` in its place). */
    attributes?: readonly string[];
  } = {},
): void {
  const parent = Object.getPrototypeOf(proto) as EventTarget;
  const base: Base = {
    add: (t, type, l, o) => parent.addEventListener.call(t, type, l as Listener, o as never),
    remove: (t, type, l, o) => parent.removeEventListener.call(t, type, l as Listener, o as never),
    dispatch: (t, e) => parent.dispatchEvent.call(t, e),
  };
  const m = guardedMethods(base);
  for (const [name, value] of Object.entries(m))
    Object.defineProperty(proto, name, { value, writable: true, configurable: true });
  const { handlers = [], attributes = [], ...rest } = options;
  addAttributeTypes(proto, attributes);
  defineHandlers(proto, handlers, m);
  if (Object.keys(rest).length) prototypeOptions.set(proto, rest);
}
/** The options of a guarded prototype, which its instances take when they are adopted. */
const prototypeOptions = new WeakMap<object, GuardOptions>();

/** Gives an instance of a guarded prototype its owner and the prototype's options. */
export function adoptInstance(target: object, dispatch = currentWorkerDispatch()): void {
  adoptTarget(target, dispatch);
  for (let p = Object.getPrototypeOf(target); p; p = Object.getPrototypeOf(p)) {
    const o = prototypeOptions.get(p);
    if (o) {
      targetOptions.set(target, o);
      return;
    }
  }
}

/**
 * Guards a target the host created (an AbortSignal, a MessagePort): own methods over the ones it
 * had, and its handler attributes (`on<type>`), as HTML's event handlers: the first non-null
 * value adds a listener that calls whatever the attribute holds when the event comes, `null`
 * removes it. `started` runs when one is first set (a MessagePort's `onmessage` starts it).
 */
export function guardTarget<T extends EventTarget>(
  target: T,
  dispatch: WorkerDispatch | undefined,
  options: GuardOptions & { handlers?: readonly string[]; started?: (type: string) => void } = {},
): T {
  if (wrappers.has(target) || owners.has(target)) return target;
  if (dispatch) owners.set(target, dispatch);
  wrappers.set(target, new Map());
  const { handlers = [], started, ...rest } = options;
  targetOptions.set(target, rest);
  const own = target as unknown as Record<string, unknown>;
  const add = own.addEventListener as AddMethod;
  const remove = own.removeEventListener as RemoveMethod;
  const dispatchEvent = own.dispatchEvent as DispatchMethod;
  const m = guardedMethods({
    add: (t, type, l, o) => add.call(t, type, l, o),
    remove: (t, type, l, o) => remove.call(t, type, l, o),
    dispatch: (t, e) => dispatchEvent.call(t, e),
  });
  for (const [name, value] of Object.entries(m))
    Object.defineProperty(target, name, { value, writable: true, configurable: true });
  defineHandlers(target, handlers, m, started);
  return target;
}

/**
 * Event handler attributes (`on<type>`) on `on` (a target, or a prototype for its instances), as
 * HTML's, through the guarded `methods`: the first non-null value adds a listener that calls
 * whatever the attribute holds when the event comes, `null` removes it. A host's own accessors
 * would add the handler where no guard sees it (Chromium's, or Node's from its internals).
 * `started` runs when one is first set (a MessagePort's `onmessage` starts it).
 */
function defineHandlers(
  on: object,
  types: readonly string[],
  methods: { addEventListener: AddMethod; removeEventListener: RemoveMethod },
  started?: (type: string) => void,
): void {
  addAttributeTypes(on, types);
  for (const type of types) {
    const slots = new WeakMap<
      object,
      { value: unknown; listener: (this: unknown, event: Event) => unknown }
    >();
    Object.defineProperty(on, `on${type}`, {
      configurable: true,
      get(this: EventTarget) {
        return slots.get(this)?.value ?? null;
      },
      set(this: EventTarget, value: unknown) {
        const handler =
          typeof value === "function" || (typeof value === "object" && value !== null)
            ? value
            : null;
        const slot = slots.get(this);
        if (handler === null) {
          if (slot) methods.removeEventListener.call(this, type, slot.listener);
          slots.delete(this);
          return;
        }
        if (slot) {
          slot.value = handler;
          return;
        }
        const s = {
          value: handler,
          listener(this: unknown, event: Event): unknown {
            const fn = s.value;
            return typeof fn === "function" ? fn.call(this, event) : undefined;
          },
        };
        slots.set(this, s);
        methods.addEventListener.call(this, type, s.listener);
        started?.(type);
      },
    });
  }
}

/**
 * Runs `run`, whose dispatches on `target` (at this listener depth) are CellB's own: no
 * exception leaves them; the first is returned to the caller (a WebSocket's read loop), with
 * the policy they ran under.
 */
export function dispatchInternally<R>(
  target: EventTarget,
  run: () => R,
  policy?: DispatchExceptionPolicy,
): { value: R; error?: { value: unknown }; policy: DispatchExceptionPolicy } {
  const a: Ambient = { target, depth, policy };
  ambients.push(a);
  try {
    const value = run();
    return { value, error: a.first, policy: policy ?? dispatchOf(target).policy };
  } finally {
    ambients.splice(ambients.lastIndexOf(a), 1);
  }
}

/**
 * Runs `run` (an abort): the trusted `abort` events it dispatches (the signal's and its
 * dependents') share one frame, so under `propagate` the first exception ends them all, as
 * workerd's signal aborts its dependents without running their listeners once one threw. The
 * first exception is returned.
 */
function abortingWith<R>(dispatch: WorkerDispatch, run: () => R): { error?: { value: unknown } } {
  const frame = new Frame(dispatch, dispatch.policy);
  const a: Ambient = { depth, frame, dispatch, joined: [] };
  ambients.push(a);
  try {
    run();
  } finally {
    ambients.splice(ambients.lastIndexOf(a), 1);
    for (const event of a.joined ?? []) if (frames.get(event) === frame) frames.delete(event);
  }
  return { error: frame.error };
}

/** One Worker's listener exceptions: `policy` (default `report`), its global, where logs go. */
export function workerDispatch(
  opts: {
    policy?: DispatchExceptionPolicy;
    /** The Worker's global scope as an event target (a browser realm's `globalThis`). */
    global?: EventTarget;
    /** The Worker's name in the host's log lines. */
    name?: string;
    /** Where an exception reported and not handled goes (default: one line on stderr). */
    log?: (error: unknown) => void;
    /**
     * The Worker's global object as its code sees it, whose `on<type>` properties its global
     * scope's dispatches call, as workerd's (default: `global`).
     */
    handlers?: object;
  } = {},
): WorkerDispatch {
  const policy = opts.policy ?? "report";
  const global = opts.global ?? new HostEventTarget();
  if (opts.handlers && opts.handlers !== global) handlerObjects.set(global, opts.handlers);
  const log = opts.log ?? ((e: unknown) => reportUncaught(opts.name ?? "worker", e));
  // HTML's "in error reporting mode": an exception reported while the `error` event is being
  // dispatched (an `error` listener that throws) is logged, never dispatched again.
  let reporting = false;
  const d: WorkerDispatch = {
    policy,
    global,
    reportError(error) {
      if (reporting) {
        log(error);
        return;
      }
      reporting = true;
      const frame = new Frame(d, policy);
      let result: boolean;
      try {
        const event = new ErrorEventClass("error", {
          message: uncaughtMessage(error),
          error,
          filename: "",
          lineno: 0,
          colno: 0,
        });
        frames.set(event, frame);
        try {
          readHandler(HOST, global, event);
          result = HOST.dispatch(global, event);
        } finally {
          readHandlers.delete(event);
          frames.delete(event);
        }
      } finally {
        reporting = false;
      }
      if (frame.error && policy === "propagate") throw frame.error.value;
      // Not cancelable (workerd's): always logged.
      if (result) log(error);
    },
    logUncaught: log,
    dispatchFromRuntime(event, p = policy) {
      const frame = new Frame(d, p);
      frames.set(event, frame);
      let result: boolean;
      try {
        readHandler(HOST, global, event);
        result = HOST.dispatch(global, event);
      } finally {
        readHandlers.delete(event);
        frames.delete(event);
      }
      if (frame.error && p === "propagate") log(frame.error.value);
      return result;
    },
  };
  owners.set(global, d);
  return d;
}

/**
 * A MessagePort's delivery, as workerd's (messagechannel.ts, `#dispatchMessage`): under `report`,
 * every listener runs and the first exception is also dispatched as a `messageerror` event's
 * data; under `propagate`, the first exception ends the dispatch and is dispatched as the data
 * of a second `message` event, whose own exception escapes as an unhandled rejection.
 */
function portFollowUp(port: EventTarget, event: Event, frame: Frame): void {
  if (event.type !== "message" || !frame.error) return;
  const data = frame.error.value;
  if (frame.policy === "report") {
    port.dispatchEvent(new MessageEvent("messageerror", { data }));
    return;
  }
  const { error } = dispatchInternally(
    port,
    () => port.dispatchEvent(new MessageEvent("message", { data })),
    "propagate",
  );
  if (error) void Promise.reject(error.value);
}

/** Guards a MessagePort of Worker code. */
function guardPort(port: MessagePort, dispatch: WorkerDispatch): void {
  guardTarget(port, dispatch, {
    handlers: ["message", "messageerror"],
    started: (type) => {
      if (type === "message") port.start();
    },
    afterRuntimeDispatch: portFollowUp,
  });
}

/** Guards an AbortSignal of Worker code. */
function guardSignal<T extends AbortSignal>(signal: T, dispatch: WorkerDispatch | undefined): T {
  return guardTarget(signal, dispatch, { handlers: ["abort"], hostInternals: true });
}

/**
 * Guards an AbortSignal the host made for Worker code (a Request's `signal`): its listeners'
 * exceptions are the Worker's (`dispatch`, default the one whose event runs now).
 */
export function guardWorkerSignal<T extends AbortSignal>(
  signal: T,
  dispatch = currentWorkerDispatch(),
): T {
  return guardSignal(signal, dispatch);
}

/** `instanceof C` holds for every instance of `Host` too; a subclass of `C` keeps its own. */
function hostInstances(C: object, Host: abstract new (...args: never[]) => unknown): void {
  Object.defineProperty(C, Symbol.hasInstance, {
    configurable: true,
    value(this: unknown, v: unknown): boolean {
      return this === C ? v instanceof Host : Function.prototype[Symbol.hasInstance].call(this, v);
    },
  });
}

/** The event globals of Worker code: workerd's, whose listeners' exceptions are the Worker's. */
export interface WorkerEventGlobals {
  EventTarget: typeof EventTarget;
  AbortController: typeof AbortController;
  AbortSignal: typeof AbortSignal;
  MessageChannel: typeof MessageChannel | undefined;
  ErrorEvent: typeof ErrorEventClass;
  addEventListener: EventTarget["addEventListener"];
  removeEventListener: EventTarget["removeEventListener"];
  dispatchEvent: EventTarget["dispatchEvent"];
  reportError: (error: unknown) => void;
  queueMicrotask: (callback: VoidFunction) => void;
}

/**
 * The event globals of the Worker `worker()` gives (called whenever one is needed: the Worker
 * whose event runs now, else the bundle's own): `EventTarget`, `AbortController`, `AbortSignal`
 * and `MessageChannel` (over `MessageChannel`, default the host's) whose listeners' exceptions
 * are the Worker's, and its global scope's `addEventListener`, `removeEventListener`,
 * `dispatchEvent`, `reportError` and `queueMicrotask`.
 */
export function workerEventGlobals(
  worker: () => WorkerDispatch,
  opts: { MessageChannel?: typeof globalThis.MessageChannel } = {},
): WorkerEventGlobals {
  class EventTarget extends HostEventTarget {
    constructor() {
      super();
      owners.set(this, worker());
    }
  }
  guardPrototype(EventTarget.prototype);
  named(EventTarget, "EventTarget");
  // Host event targets are instances too (a WebSocket, a signal), as on workerd.
  hostInstances(EventTarget, HostEventTarget);

  const HostController = globalThis.AbortController;
  const HostSignal = globalThis.AbortSignal;
  // Over workerd's own (ws/workers-abort.ts): a signal aborted without a reason, or by
  // `AbortSignal.timeout()`, holds workerd's reason.
  class AbortController extends WorkersAbortController {
    constructor() {
      super();
      guardSignal(super.signal, worker());
    }
    override abort(reason?: unknown): void {
      const d = worker();
      const { error } = abortingWith(d, () => super.abort(reason));
      // Without the flag: out of abort(), once the signal and its dependents are aborted.
      if (error && d.policy === "propagate") throw error.value;
    }
  }
  named(AbortController, "AbortController");
  hostInstances(AbortController, HostController);
  // `new AbortSignal()` throws as the host's; its prototype and instances are the host's.
  const AbortSignal = named(function AbortSignal() {
    throw new TypeError("Illegal constructor");
  }, "AbortSignal") as unknown as typeof globalThis.AbortSignal;
  Object.setPrototypeOf(AbortSignal, HostSignal);
  Object.defineProperties(AbortSignal, {
    prototype: { value: HostSignal.prototype, writable: false },
    abort: {
      value: function abort(reason?: unknown) {
        return guardSignal(WorkersAbortSignal.abort(reason), worker());
      },
      writable: true,
      configurable: true,
    },
    timeout: {
      value: function timeout(ms: number) {
        return guardSignal(WorkersAbortSignal.timeout(ms), worker());
      },
      writable: true,
      configurable: true,
    },
    any: {
      value: function any(signals: Iterable<AbortSignal>) {
        return guardSignal(WorkersAbortSignal.any([...signals]), worker());
      },
      writable: true,
      configurable: true,
    },
  });
  hostInstances(AbortSignal, HostSignal);

  const BaseChannel = opts.MessageChannel ?? globalThis.MessageChannel;
  const MessageChannel = BaseChannel
    ? named(
        class MessageChannel extends BaseChannel {
          constructor() {
            super();
            const d = worker();
            guardPort(this.port1, d);
            guardPort(this.port2, d);
          }
        },
        "MessageChannel",
      )
    : undefined;

  const target = () => worker().global;
  return {
    EventTarget: EventTarget as unknown as typeof globalThis.EventTarget,
    AbortController: AbortController as unknown as typeof globalThis.AbortController,
    AbortSignal,
    MessageChannel,
    ErrorEvent: ErrorEventClass,
    addEventListener: ((type: string, listener: unknown, options?: unknown) =>
      hostGuarded.addEventListener.call(
        target(),
        type,
        listener,
        options,
      )) as EventTarget["addEventListener"],
    removeEventListener: ((type: string, listener: unknown, options?: unknown) =>
      hostGuarded.removeEventListener.call(
        target(),
        type,
        listener,
        options,
      )) as EventTarget["removeEventListener"],
    dispatchEvent: (event: Event) => hostGuarded.dispatchEvent.call(target(), event),
    reportError(...args: unknown[]) {
      if (args.length === 0)
        throw new TypeError(
          "Failed to execute 'reportError' on 'ServiceWorkerGlobalScope': parameter 1 is not of type 'Value'.",
        );
      worker().reportError(args[0]);
    },
    queueMicrotask(...args: unknown[]) {
      const callback = args[0];
      if (typeof callback !== "function")
        throw new TypeError(
          "Failed to execute 'queueMicrotask' on 'ServiceWorkerGlobalScope': parameter 1 is not of type 'function'.",
        );
      queueWorkerMicrotask(worker(), callback as () => void);
    },
  };
}

/**
 * workerd's ServiceWorkerGlobalScope::queueMicrotask, once its argument is a function: a
 * callback's exception is reported at the Worker's global (its `error` event, whatever
 * spec_compliant_dispatch_exceptions says), and one an `error` listener throws while it is
 * reported is logged; the next task runs. The host's would make it an uncaught exception of the
 * Node host (statewalker/cellb.dev#594). The realm's own is looked up when called: a browser's
 * async-context polyfill wraps it.
 */
export function queueWorkerMicrotask(worker: WorkerDispatch, callback: () => void): void {
  globalThis.queueMicrotask(() => {
    try {
      callback();
    } catch (error) {
      try {
        worker.reportError(error);
      } catch (thrown) {
        worker.logUncaught(thrown);
      }
    }
  });
}

/**
 * workerd's `process.nextTick` (src/node/internal/internal_process.ts) for the Worker `worker()`
 * gives: `queueMicrotask(() => { cb(...args); })`, so a tick runs in the microtasks' order (not
 * before promise reactions, as Node's), takes any callback, and what it throws (a callback that
 * is no function: `cb is not a function`) is reported at the Worker's global
 * (statewalker/cellb.dev#594).
 */
export function workerNextTick(
  worker: () => WorkerDispatch,
): (callback: unknown, ...args: unknown[]) => void {
  return function nextTick(cb: unknown, ...args: unknown[]) {
    queueWorkerMicrotask(worker(), () => {
      // workerd's message for a callback that is no function, whatever this code is minified to.
      if (typeof cb !== "function") throw new TypeError("cb is not a function");
      cb(...args);
    });
  };
}
