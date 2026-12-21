import { asyncSlot } from "./async-context.js";
import { currentStorage, type DurableObjectStorage } from "./storage.js";

/** The innermost blockConcurrencyWhile() section the running code belongs to (Node, AsyncContext). */
const sectionSlot = asyncSlot("cellb.critical-section");
const byStorage = new WeakMap<DurableObjectStorage, CriticalSections>();

// ---- Context without AsyncLocalStorage or AsyncContext (browsers today) -------------------------
//
// Two sources tell where the running code comes from there:
//
// - the node:async_hooks polyfill's frames, once `installAsyncContext()` made continuations carry
//   them (nodejs_compat, whose awaits are lowered): cellb keeps its own keys in them;
// - V8's async stack traces, for native awaits: a section's callback (and an event's handler)
//   runs inside an async function of a unique name, which stays in the async stack of everything
//   the callback awaits. Other engines' stacks have no async frames: a probe turns this off there.
//
// Neither sees through everything (a callback not awaited, a continuation of cellb's own code), so
// in a browser a section waits for its siblings only where the code is known to be this object's
// event and outside its open sections; when nothing is known it runs as called, as before.

const POLYFILL_STATE = Symbol.for("cellb.asyncContext.state");
type PolyfillState = { current: ReadonlyMap<unknown, unknown>; propagate: boolean };
const polyfill = (): PolyfillState | undefined => {
  const s = (globalThis as Record<symbol, PolyfillState | undefined>)[POLYFILL_STATE];
  return s?.propagate ? s : undefined;
};
const SECTION_KEY = { name: "cellb.critical-section" };
const OBJECT_KEY = { name: "cellb.critical-sections.object" };
function polyfillGet(key: object): unknown {
  return polyfill()?.current.get(key);
}
function polyfillRun<R>(key: object, value: unknown, fn: () => R): R {
  const s = polyfill();
  if (!s) return fn();
  const prev = s.current;
  s.current = new Map(s.current).set(key, value);
  try {
    return fn();
  } finally {
    s.current = prev;
  }
}

const SECTION_FRAME = "__cellbSection";
const EVENT_FRAME = "__cellbEvent";
/** A stateless Worker event's frame: code known to run for a request, but no object's. */
const WORKER_FRAME = "__cellbWorkerEvent";
/** OBJECT_KEY's value in a stateless Worker event (polyfill frames). */
const WORKER_EVENT = { name: "cellb.worker-event" };
const PROBE_FRAME = "__cellbProbe";
/** Calls `fn` inside an async function named `<prefix><id>__`, which its awaits keep in the stack. */
function framed<R>(prefix: string, id: number, fn: () => R): Promise<Awaited<R>> {
  const name = `${prefix}${id}__`;
  const frames = {
    async [name]() {
      return await fn();
    },
  };
  return frames[name]() as Promise<Awaited<R>>;
}
function stackFrames(prefix: string): number[] {
  const E = Error as { stackTraceLimit?: number };
  const limit = E.stackTraceLimit;
  let stack: string;
  try {
    E.stackTraceLimit = Number.POSITIVE_INFINITY;
    stack = new Error().stack ?? "";
  } catch {
    return [];
  } finally {
    E.stackTraceLimit = limit;
  }
  const ids: number[] = [];
  for (const m of stack.matchAll(new RegExp(`${prefix}(\\d+)__`, "g"))) ids.push(Number(m[1]));
  return ids;
}
/** Whether the engine's stacks hold async frames (V8): probed once, where there is no slot. */
let asyncStacks = false;
if (!sectionSlot)
  void framed(PROBE_FRAME, 0, async () => {
    await null;
    return stackFrames(PROBE_FRAME).includes(0);
  }).then(
    (works) => {
      asyncStacks = works;
    },
    () => {},
  );

let nextToken = 0;
/** Objects by number, for the event frames of stacks. */
const byNumber = new Map<number, WeakRef<CriticalSections>>();

/**
 * Where code running now comes from: its object's sections, the sections it is inside, and
 * whether it is known to run for a request (a Worker's event or an object's).
 */
interface Origin {
  sections?: CriticalSections;
  tokens: readonly unknown[];
  inEvent: boolean;
}
function origin(): Origin {
  if (sectionSlot) {
    const storage = currentStorage();
    return {
      sections: storage && byStorage.get(storage),
      tokens: [sectionSlot.get()],
      inEvent: inWorkerEvent(),
    };
  }
  const tokens: unknown[] = [polyfillGet(SECTION_KEY)];
  const known = eventOf();
  return {
    sections: known === WORKER_EVENT ? undefined : (known as CriticalSections | undefined),
    tokens: asyncStacks ? [...tokens, ...stackFrames(SECTION_FRAME)] : tokens,
    inEvent: known !== undefined,
  };
}

/**
 * The event code runs for, in a browser: an object's sections, WORKER_EVENT, or undefined when
 * unknown. The innermost event wins: an object's event called from a Worker's runs for the object.
 */
function eventOf(): CriticalSections | typeof WORKER_EVENT | undefined {
  const known = polyfillGet(OBJECT_KEY) as CriticalSections | typeof WORKER_EVENT | undefined;
  if (known || !asyncStacks) return known;
  for (const [, frame, n] of eventFrames()) {
    if (frame === WORKER_FRAME) return WORKER_EVENT;
    const sections = byNumber.get(Number(n))?.deref();
    if (sections) return sections;
    byNumber.delete(Number(n));
  }
  return undefined;
}
function eventFrames(): RegExpMatchArray[] {
  const E = Error as { stackTraceLimit?: number };
  const limit = E.stackTraceLimit;
  try {
    E.stackTraceLimit = Number.POSITIVE_INFINITY;
    const stack = new Error().stack ?? "";
    return [...stack.matchAll(new RegExp(`(${EVENT_FRAME}|${WORKER_FRAME})(\\d+)__`, "g"))];
  } catch {
    return [];
  } finally {
    E.stackTraceLimit = limit;
  }
}

let nextWorkerEvent = 0;
/**
 * Runs a stateless Worker event's handler so that code can tell it runs for a request (in a
 * browser: a promise of an object it settles waits for the object's input lock). On Node the
 * Worker's rejection scope tells it, and `fn` runs as called.
 */
export function inStatelessEvent<R>(fn: () => R): R | Promise<Awaited<R>> {
  if (sectionSlot) return fn();
  return polyfillRun(OBJECT_KEY, WORKER_EVENT, () =>
    asyncStacks ? framed(WORKER_FRAME, ++nextWorkerEvent, fn) : fn(),
  );
}

/**
 * An object's blockConcurrencyWhile() sections, as workerd's input lock holds them
 * (io/io-gate.c++): sibling sections run one after another in call order, a section started from
 * inside another's callback runs inside it at once, and a timer set outside every open section
 * fires only once they have ended. Telling a nested call from a sibling needs to know where the
 * call comes from: async context on Node, polyfill frames and async stacks in a browser (above).
 */
export class CriticalSections {
  /** Sections running now (their tokens), the nested ones with their parents. */
  readonly #open = new Set<unknown>();
  /** The last outermost section queued: the next one starts once it has settled. */
  #tail: Promise<unknown> = Promise.resolve();
  /** Callbacks waiting for the open sections to end. */
  #held: (() => void)[] = [];
  readonly #number = ++nextToken;

  constructor(storage: DurableObjectStorage) {
    byStorage.set(storage, this);
    if (!sectionSlot) byNumber.set(this.#number, new WeakRef(this));
  }

  /**
   * Runs an event's handler so that the sections can tell its code (in a browser; on Node the
   * storage's own async context does).
   */
  event<R>(fn: () => R): R | Promise<Awaited<R>> {
    if (sectionSlot) return fn();
    return polyfillRun(OBJECT_KEY, this, () =>
      asyncStacks ? framed(EVENT_FRAME, this.#number, fn) : fn(),
    );
  }

  /** Runs `fn` as a section: at once when nested in an open one, else after the ones queued. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    const here = origin();
    const token = ++nextToken;
    const start = (): Promise<T> => {
      this.#open.add(token);
      let done: Promise<T>;
      try {
        done = Promise.resolve(this.#enter(token, fn));
      } catch (e) {
        done = Promise.reject(e);
      }
      return done.finally(() => this.#end(token));
    };
    if (here.tokens.some((t) => this.#open.has(t))) return start();
    // In a browser, code not known to be this object's event (its context lost) runs as called:
    // queueing a nested call behind its own parent would deadlock.
    if (!sectionSlot && here.sections !== this) return start();
    const run = this.#tail.then(start);
    this.#tail = run.catch(() => {});
    return run;
  }

  #enter<T>(token: number, fn: () => Promise<T>): Promise<T> {
    if (sectionSlot) return sectionSlot.run(token, fn);
    return polyfillRun(SECTION_KEY, token, () =>
      asyncStacks ? framed(SECTION_FRAME, token, fn) : fn(),
    ) as Promise<T>;
  }

  #end(token: number): void {
    this.#open.delete(token);
    if (this.#open.size > 0) return;
    const held = this.#held;
    this.#held = [];
    for (const cb of held) cb();
  }

  /** Whether code from `from` must wait for the open sections (it belongs to none of them). */
  holds(from: Origin): boolean {
    return this.#open.size > 0 && !from.tokens.some((t) => this.#open.has(t));
  }

  /** Runs `cb` now, or once the open sections end when `from` is outside them. */
  deliver(from: Origin, cb: () => void): void {
    if (this.holds(from)) this.#held.push(cb);
    else cb();
  }
}

/**
 * Runs an event's handler of the object whose storage is `storage` so that its sections can tell
 * the handler's code (in a browser; on Node the storage's own async context does).
 */
export function inObjectEvent<R>(
  storage: DurableObjectStorage,
  fn: () => R,
): R | Promise<Awaited<R>> {
  const sections = byStorage.get(storage);
  return sections ? sections.event(fn) : fn();
}

/**
 * Wraps a timer callback of the code running now: when it belongs to a Durable Object's event,
 * the callback fires only once that object's critical sections opened outside it have ended, as
 * workerd's timers wait for the input lock.
 */
export function gatedTimerCallback(cb: () => void): () => void {
  const from = origin();
  const sections = from.sections;
  return sections ? () => sections.deliver(from, cb) : cb;
}

type TimerHandler = (...args: unknown[]) => void;
type Handle = ReturnType<typeof setTimeout>;
/** Gated timers not run yet, so that clearTimeout() also drops a held callback. */
const cleared = new Map<unknown, { cleared: boolean }>();
// The realm's timers when called (a browser's async_hooks polyfill wraps them after this loads).
const realSetTimeout = (h: TimerHandler, ms?: number, ...a: unknown[]): Handle =>
  globalThis.setTimeout(h, ms, ...a);
const realSetInterval = (h: TimerHandler, ms?: number, ...a: unknown[]): Handle =>
  globalThis.setInterval(h, ms, ...a);
const realClearTimeout = (h?: Handle) => globalThis.clearTimeout(h);
const realClearInterval = (h?: Handle) => globalThis.clearInterval(h);

/**
 * workerd's `setTimeout`: in a Durable Object, a callback set outside its open
 * blockConcurrencyWhile() sections fires once they have ended (statewalker/cellb.dev#518).
 */
export function gatedSetTimeout(handler: unknown, ms?: number, ...args: unknown[]): Handle {
  const from = typeof handler === "function" ? origin() : undefined;
  const sections = from?.sections;
  if (!sections || !from) return realSetTimeout(handler as TimerHandler, ms, ...args);
  const state = { cleared: false };
  const handle = realSetTimeout(() => {
    cleared.delete(handle);
    sections.deliver(from, () => {
      if (!state.cleared) (handler as TimerHandler)(...args);
    });
  }, ms);
  cleared.set(handle, state);
  return handle;
}

// Node's `util.promisify(setTimeout)` reads this: the promise resolves as the gated timer fires.
const PROMISIFY = Symbol.for("nodejs.util.promisify.custom");
if ((globalThis.setTimeout as unknown as Record<symbol, unknown>)[PROMISIFY])
  Object.defineProperty(gatedSetTimeout, PROMISIFY, {
    value: <T>(ms?: number, value?: T) =>
      new Promise<T | undefined>((resolve) => gatedSetTimeout(resolve, ms, value)),
  });

/**
 * workerd's `setInterval`, gated as setTimeout(): ticks while a callback is held are one tick, as
 * workerd schedules the next run of an interval once the last has run.
 */
export function gatedSetInterval(handler: unknown, ms?: number, ...args: unknown[]): Handle {
  const from = typeof handler === "function" ? origin() : undefined;
  const sections = from?.sections;
  if (!sections || !from) return realSetInterval(handler as TimerHandler, ms, ...args);
  const state = { cleared: false };
  let pending = false;
  const handle = realSetInterval(() => {
    if (pending) return;
    pending = true;
    sections.deliver(from, () => {
      pending = false;
      if (!state.cleared) (handler as TimerHandler)(...args);
    });
  }, ms);
  cleared.set(handle, state);
  return handle;
}

/** clearTimeout()/clearInterval() of a gated timer: also drops its held callback. */
export function gatedClearTimer(handle?: Handle): void {
  const state = cleared.get(handle);
  if (state) {
    state.cleared = true;
    cleared.delete(handle);
  }
  realClearTimeout(handle);
}
export function gatedClearInterval(handle?: Handle): void {
  gatedClearTimer(handle);
  realClearInterval(handle);
}

/** ES2024's `PromiseWithResolvers`. */
interface Resolvers<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

/** The Worker event code runs in now, as core/worker-rejections.ts scopes it (Node). */
const WORKER_EVENTS = Symbol.for("cellb.workerRejections");
function inWorkerEvent(): boolean {
  const scope = (globalThis as Record<symbol, unknown>)[WORKER_EVENTS] as
    | { getStore(): unknown }
    | undefined;
  return scope?.getStore() !== undefined;
}

/** The object whose event makes a promise now, if any (cheap when no object exists). */
function creatorOf(): CriticalSections | undefined {
  if (sectionSlot) {
    const storage = currentStorage();
    return storage && byStorage.get(storage);
  }
  if (byNumber.size === 0) return undefined;
  const known = eventOf();
  return known === WORKER_EVENT ? undefined : (known as CriticalSections | undefined);
}

type Settle = (value?: unknown) => void;
/**
 * The resolvers of a promise `creator`'s event made: settled from another request (a Worker's
 * event, another object's) while the creator has open blockConcurrencyWhile() sections, the
 * settlement waits for them to end. The first call wins, as with the native resolvers.
 */
function gateResolvers(
  creator: CriticalSections,
  resolve: Settle,
  reject: Settle,
): [Settle, Settle] {
  let called = false;
  const gate =
    (settle: Settle): Settle =>
    (value) => {
      if (called) return;
      called = true;
      const by = origin();
      if (by.sections !== creator && by.inEvent) creator.deliver(by, () => settle(value));
      else settle(value);
    };
  return [gate(resolve), gate(reject)];
}

const NativePromise = Promise;
type Executor = (resolve: Settle, reject: Settle) => unknown;

/**
 * workerd's `Promise` with `handle_cross_request_promise_resolution` (statewalker/cellb.dev#339):
 * a promise a Durable Object's event made, settled from another request, settles in the object's
 * context, behind its input lock: while the object has open blockConcurrencyWhile() sections, the
 * settlement waits for them to end. Settled from the object's own code, it settles at once.
 *
 * Worker bundles get it as their `Promise` (workersGlobalDefines): `new Promise(executor)`, its
 * subclasses and `Promise.withResolvers()` hold their resolvers so. A promise it makes is the
 * realm's own Promise (its prototype is the realm's), so `instanceof Promise`, `Promise.resolve(p)
 * === p` and `async` functions' promises are as before; the static methods run the realm's own.
 * A promise the engine makes itself (an `async` function's, `then()`'s) settles as its code runs:
 * one awaiting a promise held here resumes when that one settles. It is named "Promise", as the
 * realm's (a property's function takes its key as its name).
 */
export const GatedPromise = {
  Promise: function (this: unknown, executor: Executor) {
    if (!new.target) return (NativePromise as unknown as (e: unknown) => unknown)(executor);
    const creator = typeof executor === "function" ? creatorOf() : undefined;
    const gated: unknown = creator
      ? (resolve: Settle, reject: Settle) => executor(...gateResolvers(creator, resolve, reject))
      : executor;
    return Reflect.construct(NativePromise, [gated], new.target);
  },
}.Promise as unknown as PromiseConstructor;
Object.defineProperty(GatedPromise, "prototype", {
  value: NativePromise.prototype,
  writable: false,
});
Object.defineProperty(GatedPromise, Symbol.species, {
  get() {
    return this;
  },
  configurable: true,
});
const statics = NativePromise as unknown as Record<string, (...a: unknown[]) => unknown>;
for (const name of ["all", "allSettled", "any", "race", "reject", "resolve", "try"])
  if (typeof statics[name] === "function")
    Object.defineProperty(GatedPromise, name, {
      value: {
        [name](this: unknown, ...args: unknown[]) {
          return statics[name].apply(this === GatedPromise ? NativePromise : this, args);
        },
      }[name],
      writable: true,
      configurable: true,
    });
Object.defineProperty(GatedPromise, "withResolvers", {
  value: function withResolvers<T>(this: PromiseConstructor): Resolvers<T> {
    let resolve!: Resolvers<T>["resolve"];
    let reject!: Resolvers<T>["reject"];
    const promise = new this<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  },
  writable: true,
  configurable: true,
});

/**
 * `Promise.withResolvers()` of GatedPromise: bundles built before Worker code's `Promise` was
 * GatedPromise call it as `__cellbPromiseWithResolvers`.
 */
export function gatedWithResolvers<T>(): Resolvers<T> {
  return (GatedPromise as unknown as { withResolvers<V>(): Resolvers<V> }).withResolvers<T>();
}
