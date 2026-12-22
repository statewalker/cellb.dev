import { asyncSlot, syncSlot } from "./async-context.js";
import { logWorkerUncaught } from "./dispatch-exceptions.js";
import { currentEvent, stopWith } from "./event-work.js";
import { currentStorage, type DurableObjectStorage } from "./storage.js";

/** The innermost blockConcurrencyWhile() section the running code belongs to (Node, AsyncContext). */
const sectionSlot = asyncSlot("cellb.critical-section");
const byStorage = new WeakMap<DurableObjectStorage, CriticalSections>();
/**
 * Without async context: the section whose callback runs synchronously now (up to its first
 * `await`). With currentStorage() (storage.ts: the object whose event handler runs synchronously
 * now), it tells code where neither the polyfill's frames nor async stacks do (another engine's
 * stacks, a callback the stack method cannot see).
 */
const syncSection = sectionSlot ? undefined : syncSlot("cellb.critical-section");

// ---- Context without AsyncLocalStorage or AsyncContext (browsers today) -------------------------
//
// Two sources tell where the running code comes from there:
//
// - the node:async_hooks polyfill's frames, once `installAsyncContext()` made continuations carry
//   them (nodejs_compat, whose awaits are lowered): cellb keeps its own keys in them;
// - V8's async stack traces, for native awaits: a section's callback (and an event's handler)
//   runs inside an async function of a unique name, which stays in the async stack of everything
//   the callback awaits. Other engines' stacks have no async frames: a probe turns this off there;
// - the synchronous window (`syncSection`, and storage.ts's current object): what runs
//   synchronously inside an event's handler or a section's callback, up to its first `await`.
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
  const tokens: unknown[] = [polyfillGet(SECTION_KEY), syncSection?.get()];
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
 * Without polyfill frames, a section running synchronously names its storage (`currentStorage()`).
 */
function eventOf(): CriticalSections | typeof WORKER_EVENT | undefined {
  const known = polyfillGet(OBJECT_KEY) as CriticalSections | typeof WORKER_EVENT | undefined;
  if (known) return known;
  const storage = currentStorage();
  const current = storage && byStorage.get(storage);
  if (current || !asyncStacks) return current;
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
    const slot = syncSection as NonNullable<typeof syncSection>;
    return polyfillRun(SECTION_KEY, token, () =>
      slot.run(token, () => (asyncStacks ? framed(SECTION_FRAME, token, fn) : fn())),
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
 * A timer callback of Worker code: what it throws is the Worker's uncaught exception, logged
 * (statewalker/cellb.dev#594). workerd runs the callback in IoContext::run, which logs a
 * JavaScript exception and goes on, an interval rescheduled; the host's timer would make it an
 * uncaught exception of the host process, which ends a Node host that handles none. A handler
 * that is no function (a string) is the host's to refuse. nodejs_compat's `setImmediate` and
 * `node:timers` wrap theirs too on a Node host (node-compat/worker-timers.ts).
 */
export function loggedTimerCallback(handler: unknown): (...args: unknown[]) => void {
  if (typeof handler !== "function") return handler as TimerHandler;
  return (...args: unknown[]) => {
    try {
      handler(...args);
    } catch (error) {
      logWorkerUncaught(error);
    }
  };
}

/**
 * The timers of stateless events not done yet → what forgets them in their event (event-work.ts):
 * a host's handle object (Node's) weakly, a number (a browser's) until its timer is done.
 */
const eventTimerObjects = new WeakMap<object, () => void>();
const eventTimerNumbers = new Map<unknown, () => void>();
const eventTimers = {
  get: (h: unknown) =>
    typeof h === "object" && h !== null ? eventTimerObjects.get(h) : eventTimerNumbers.get(h),
  set(h: unknown, forget: () => void): void {
    if (typeof h === "object" && h !== null) eventTimerObjects.set(h, forget);
    else eventTimerNumbers.set(h, forget);
  },
  delete(h: unknown): void {
    if (typeof h === "object" && h !== null) eventTimerObjects.delete(h);
    else eventTimerNumbers.delete(h);
  },
};

/**
 * The host's timer for a callback of Worker code that no Durable Object's sections hold: in a
 * stateless event, one its teardown clears (core/event-work.ts, statewalker/cellb.dev#547), and
 * none once it is torn down, as workerd's timers go with the event's IoContext.
 */
function eventTimer(
  set: (h: TimerHandler, ms?: number, ...a: unknown[]) => Handle,
  clear: (h?: Handle) => void,
  handler: unknown,
  ms: number | undefined,
  args: unknown[],
  once: boolean,
): Handle {
  return eventScheduled((run) => set(run as TimerHandler, ms, ...args), clear, handler, once);
}

/**
 * A callback of Worker code scheduled by `schedule` (a host timer, an immediate), its exception
 * logged as the Worker's (`loggedTimerCallback`), and in a stateless event cleared with `clear`
 * when the event is torn down (core/event-work.ts), as workerd's timers go with the event's
 * IoContext; once it is torn down, never run. nodejs_compat's `setImmediate` and `node:timers`
 * on a Node host go through it too (node-compat/worker-timers.ts).
 */
export function eventScheduled<H>(
  schedule: (run: (...a: unknown[]) => void) => H,
  clear: (h: H) => void,
  handler: unknown,
  once: boolean,
): H {
  const event = typeof handler === "function" ? currentEvent() : undefined;
  if (!event) return schedule(loggedTimerCallback(handler));
  if (event.down) {
    // Never fires: a handle the code may clear.
    const inert = schedule(() => {});
    clear(inert);
    return inert;
  }
  const run = loggedTimerCallback(handler);
  const handle: H = schedule(
    once
      ? (...a: unknown[]) => {
          forgetEventTimer(handle);
          run(...a);
        }
      : run,
  );
  eventTimers.set(
    handle,
    stopWith(event, () => {
      eventTimers.delete(handle);
      clear(handle);
    }),
  );
  return handle;
}

function forgetEventTimer(handle: unknown): void {
  const forget = eventTimers.get(handle);
  if (!forget) return;
  eventTimers.delete(handle);
  forget();
}

/**
 * workerd's `setTimeout`: in a Durable Object, a callback set outside its open
 * blockConcurrencyWhile() sections fires once they have ended (statewalker/cellb.dev#518). In a
 * stateless event it is cleared when the event is torn down (event-work.ts).
 */
export function gatedSetTimeout(handler: unknown, ms?: number, ...args: unknown[]): Handle {
  const from = typeof handler === "function" ? origin() : undefined;
  const sections = from?.sections;
  if (!sections || !from)
    return eventTimer(realSetTimeout, realClearTimeout, handler, ms, args, true);
  const state = { cleared: false };
  const run = loggedTimerCallback(handler);
  const handle = realSetTimeout(() => {
    cleared.delete(handle);
    sections.deliver(from, () => {
      if (!state.cleared) run(...args);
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
  if (!sections || !from)
    return eventTimer(realSetInterval, realClearInterval, handler, ms, args, false);
  const state = { cleared: false };
  const run = loggedTimerCallback(handler);
  let pending = false;
  const handle = realSetInterval(() => {
    if (pending) return;
    pending = true;
    sections.deliver(from, () => {
      pending = false;
      if (!state.cleared) run(...args);
    });
  }, ms);
  cleared.set(handle, state);
  return handle;
}

/**
 * clearTimeout()/clearInterval() of a gated timer: also drops its held callback, and forgets a
 * stateless event's timer.
 */
export function gatedClearTimer(handle?: Handle): void {
  forgetEventTimer(handle);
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

/**
 * `Promise.withResolvers()` with workerd's `handle_cross_request_promise_resolution`
 * (statewalker/cellb.dev#339): a promise a Durable Object's event made, settled from another
 * request (a Worker's event, another object's), settles in the object's context, behind its input
 * lock: while the object has open blockConcurrencyWhile() sections, the settlement waits for them
 * to end. Settled from the object's own code, it settles at once.
 *
 * Worker code gets it as `Promise.withResolvers` (workersGlobalDefines). `new Promise(executor)`'s
 * own resolvers are not held: that would take replacing Worker code's `Promise`, whose identity
 * (`p.constructor === Promise`) code relies on (docs/gaps.md).
 */
export function gatedWithResolvers<T>(): Resolvers<T> {
  let resolve!: Resolvers<T>["resolve"];
  let reject!: Resolvers<T>["reject"];
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const creator = creatorOf();
  if (!creator) return { promise, resolve, reject };
  const [r, j] = gateResolvers(creator, resolve as Settle, reject);
  return { promise, resolve: r, reject: j };
}
