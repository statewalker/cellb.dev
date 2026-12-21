import { asyncSlot, syncSlot } from "./async-context.js";
import { currentStorage, type DurableObjectStorage } from "./storage.js";

/** The innermost blockConcurrencyWhile() section the running code belongs to. */
const sectionSlot = asyncSlot("cellb.critical-section");
/**
 * Without async context: the section whose callback runs synchronously now (up to its first
 * `await`), so that a timer set there is the section's, and one set in an event's synchronous
 * part outside every section is held (wd-actor-block-concurrency-timer in Chromium).
 */
const syncSection = sectionSlot ? undefined : syncSlot("cellb.critical-section");
const byStorage = new WeakMap<DurableObjectStorage, CriticalSections>();

/**
 * An object's blockConcurrencyWhile() sections, as workerd's input lock holds them
 * (io/io-gate.c++): sibling sections run one after another in call order, a section started from
 * inside another's callback runs inside it at once, and a timer set outside every open section
 * fires only once they have ended. Telling a nested call from a sibling needs async context
 * (AsyncLocalStorage, AsyncContext); without it sections run as they are called.
 */
export class CriticalSections {
  /** Sections running now (their tokens), the nested ones with their parents. */
  readonly #open = new Set<object>();
  /** The last outermost section queued: the next one starts once it has settled. */
  #tail: Promise<unknown> = Promise.resolve();
  /** Timer callbacks waiting for the open sections to end. */
  #held: (() => void)[] = [];

  constructor(storage: DurableObjectStorage) {
    byStorage.set(storage, this);
  }

  /** Runs `fn` as a section: at once when nested in an open one, else after the ones queued. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    const slot = sectionSlot ?? syncSection;
    if (!slot) return fn();
    const token = {};
    const start = (): Promise<T> => {
      this.#open.add(token);
      let done: Promise<T>;
      try {
        done = Promise.resolve(slot.run(token, fn));
      } catch (e) {
        done = Promise.reject(e);
      }
      return done.finally(() => this.#end(token));
    };
    // Without async context a nested call is not told from a sibling after an `await`: sections
    // then run as they are called (queueing a nested one behind its parent would deadlock).
    if (!sectionSlot) return start();
    const parent = sectionSlot.get();
    if (parent !== undefined && this.#open.has(parent as object)) return start();
    const run = this.#tail.then(start);
    this.#tail = run.catch(() => {});
    return run;
  }

  /**
   * Whether code of the section `token` (none: undefined) must wait for the open sections (it
   * belongs to none of them). By default, the code running now.
   */
  #outside(token: unknown = sectionSlot?.get()): boolean {
    if (this.#open.size === 0) return false;
    return token === undefined || !this.#open.has(token as object);
  }

  #end(token: object): void {
    this.#open.delete(token);
    if (this.#open.size > 0) return;
    const held = this.#held;
    this.#held = [];
    for (const cb of held) cb();
  }

  /** Runs `cb` now, or once the open sections end when it was set outside them. */
  deliver(cb: () => void, token?: unknown): void {
    if (this.#outside(token)) this.#held.push(cb);
    else cb();
  }

  /**
   * `cb` as a timer callback set now, by code known to run in this object's event. With async
   * context the callback runs in the context it was set in, which tells its section when it
   * fires; without, the section is the one whose callback runs synchronously now.
   */
  gate(cb: () => void): () => void {
    if (sectionSlot) return () => this.deliver(cb);
    const token = syncSection?.get();
    return () => this.deliver(cb, token);
  }
}

/**
 * Wraps a timer callback of the code running now: when it belongs to a Durable Object's event,
 * the callback fires only once that object's critical sections opened outside it have ended, as
 * workerd's timers wait for the input lock.
 */
export function gatedTimerCallback(cb: () => void): () => void {
  const storage = currentStorage();
  const sections = storage && byStorage.get(storage);
  // The callback runs in the context the timer was set in, and so with its section.
  return sections ? sections.gate(cb) : cb;
}
