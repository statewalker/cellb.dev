/**
 * Worker code's timers as workerd gives them (statewalker/cellb.dev#582), over the host's gated
 * ones (critical-sections.ts: a callback waits for the input gate, and what it throws is logged as
 * the Worker's): numbers by default, as workerd's own `setTimeout`, and with
 * `enable_nodejs_global_timers` (implied by nodejs_compat from 2026-02-10) node:timers' `Timeout`
 * objects, a port of workerd's src/node/internal/internal_timers.ts, each over one of those
 * numbers. Either form clears a timer.
 */

/** Timer functions: the host's gated ones, or Worker code's. */
export interface TimerFunctions {
  setTimeout(handler: unknown, ms?: unknown, ...args: unknown[]): unknown;
  setInterval(handler: unknown, ms?: unknown, ...args: unknown[]): unknown;
  clearTimeout(timer?: unknown): void;
  clearInterval(timer?: unknown): void;
}

/** workerd's timers without enable_nodejs_global_timers: each timer is a number. */
export interface NumberTimers extends TimerFunctions {
  setTimeout(handler: unknown, ms?: unknown, ...args: unknown[]): number;
  setInterval(handler: unknown, ms?: unknown, ...args: unknown[]): number;
}

/** node:timers' `Timeout`, as workerd's global timers return it. */
export interface WorkerdTimeout {
  refresh(): WorkerdTimeout;
  unref(): WorkerdTimeout;
  ref(): WorkerdTimeout;
  hasRef(): boolean;
  close(): WorkerdTimeout;
  [Symbol.toPrimitive](): number;
}

/** workerd's timers with enable_nodejs_global_timers, and their `Timeout` class. */
export interface NodeGlobalTimers extends TimerFunctions {
  setTimeout(handler: unknown, ms?: unknown, ...args: unknown[]): WorkerdTimeout;
  setInterval(handler: unknown, ms?: unknown, ...args: unknown[]): WorkerdTimeout;
  Timeout: new (
    callback: (...args: unknown[]) => unknown,
    after?: unknown,
    args?: unknown[],
    isRepeat?: boolean,
    isRefed?: boolean,
  ) => WorkerdTimeout;
}

/** What a `Timeout` holds (workerd's private fields), and the number timers under it. */
interface TimeoutState {
  timer: number;
  callback: (...args: unknown[]) => unknown;
  after: number;
  args: unknown[];
  isRepeat: boolean;
  isRefed: boolean;
  numbers: NumberTimers;
}
// By `Timeout`: none of it is an own property, as none of workerd's private fields is.
const timeouts = new WeakMap<object, TimeoutState>();

// workerd clamps a delay to 0 through 100 years (io-context.c++'s setTimeoutImpl); a host's
// timer waits at most 2³¹−1 ms (a longer one fires at once), so a longer wait is several.
const WORKERD_MAX_DELAY = 3153600000000;
const HOST_MAX_DELAY = 2 ** 31 - 1;

/** workerd's delay of `setTimeout(f, ms)`, in whole milliseconds. */
function workerdDelay(ms: unknown): number {
  const n = ms === undefined ? 0 : +(ms as number);
  if (!(n > 0)) return 0;
  return n >= WORKERD_MAX_DELAY ? WORKERD_MAX_DELAY : Math.trunc(n);
}

/**
 * Timers that return numbers, as workerd's own `setTimeout` does, over `host`'s (a browser's
 * numbers, Node's objects): a delay as workerd reads it, a callback run with the global object
 * as `this`, one that is no function refused as workerd refuses it.
 */
export function numberTimers(host: TimerFunctions): NumberTimers {
  // The host's handle of each live timer, by its number.
  const handles = new Map<number, unknown>();
  let last = 0;
  // A host timer of `left` ms for timer `id`, through as many as a host's limit needs.
  const arm = (id: number, left: number, run: (...a: unknown[]) => unknown, args: unknown[]) => {
    handles.set(
      id,
      left <= HOST_MAX_DELAY
        ? host.setTimeout(run, left, ...args)
        : host.setTimeout(() => arm(id, left - HOST_MAX_DELAY, run, args), HOST_MAX_DELAY),
    );
  };
  const start = (name: "setTimeout" | "setInterval", repeat: boolean) =>
    function (handler: unknown, ms?: unknown, ...args: unknown[]): number {
      if (typeof handler !== "function")
        throw new TypeError(
          `Failed to execute '${name}' on 'ServiceWorkerGlobalScope': parameter 1 is not of type 'function'.`,
        );
      const delay = workerdDelay(ms);
      const id = ++last;
      const call = (a: unknown[]) => handler.apply(globalThis, a);
      if (!repeat)
        arm(
          id,
          delay,
          (...a) => {
            handles.delete(id);
            return call(a);
          },
          args,
        );
      else if (delay <= HOST_MAX_DELAY)
        handles.set(
          id,
          host.setInterval((...a: unknown[]) => call(a), delay, ...args),
        );
      else {
        const again = (): void =>
          arm(
            id,
            delay,
            (...a) => {
              again();
              return call(a);
            },
            args,
          );
        again();
      }
      return id;
    };
  const clear = (repeat: boolean) =>
    function (timer?: unknown): void {
      // A handle of the host's own (Node's node:timers gives them) is the host's to clear.
      if (typeof timer === "object" && timer !== null && !timeouts.has(timer)) {
        if (repeat) host.clearInterval(timer);
        else host.clearTimeout(timer);
        return;
      }
      // workerd takes the timer's number as a number: a numeric string, or a `Timeout` (its
      // Symbol.toPrimitive), names it too.
      const id = timer === undefined ? Number.NaN : Number(timer);
      const handle = handles.get(id);
      if (handle === undefined) return;
      handles.delete(id);
      // Either clears a timeout or an interval, as in workerd (a gated clearInterval() clears both).
      host.clearInterval(handle);
    };
  return {
    setTimeout: start("setTimeout", false),
    setInterval: start("setInterval", true),
    clearTimeout: clear(false),
    clearInterval: clear(true),
  };
}

// The largest delay node:timers honours; a larger one fires after 1 ms.
const TIMEOUT_MAX = 2 ** 31 - 1;
const DISPOSE: symbol = (Symbol as { dispose?: symbol }).dispose ?? Symbol.for("nodejs.dispose");
const PROMISIFY = Symbol.for("nodejs.util.promisify.custom");

// A Timeout's own timer, from its number timers.
function constructTimer(state: TimeoutState): void {
  state.timer = state.isRepeat
    ? state.numbers.setInterval(state.callback, state.after, ...state.args)
    : state.numbers.setTimeout(state.callback, state.after, ...state.args);
}
function clearTimer(state: TimeoutState): void {
  if (state.isRepeat) state.numbers.clearInterval(state.timer);
  else state.numbers.clearTimeout(state.timer);
}
// A method's receiver, refused unless it is a Timeout (as V8 refuses a class's private member).
function stateOf(timer: object): TimeoutState {
  const state = timeouts.get(timer);
  if (state) return state;
  throw new TypeError("Receiver must be an instance of class Timeout");
}

/**
 * node:timers' global timers over `numbers` (numberTimers'), as workerd's
 * internal_timers_global_override.ts installs them: each returns a `Timeout`, whose number is its
 * `[Symbol.toPrimitive]()`; `clearTimeout()`/`clearInterval()` take a `Timeout` or that number.
 * A callback that is no function is refused with node:validators' ERR_INVALID_ARG_TYPE, and
 * `util.promisify(setTimeout)` is timers/promises' `setTimeout()`, as workerd's
 * internal_timers_promises.ts sets it. Unlike workerd, a delay over 2³¹−1 ms emits no
 * TimeoutOverflowWarning on `process`.
 */
export function nodeGlobalTimers(numbers: NumberTimers): NodeGlobalTimers {
  // Its name survives a host's minifier, as an object literal's key (a class's own name is a
  // binding the minifier renames).
  const Timeout = Object.values({
    Timeout: class {
      constructor(
        callback: (...args: unknown[]) => unknown,
        after: unknown = 1,
        args: unknown[] = [],
        isRepeat = false,
        isRefed = false,
      ) {
        // As Node.js: a number by multiplication, 1 ms past what a 32-bit integer holds.
        let delay = (after as number) * 1;
        if (delay > TIMEOUT_MAX) delay = 1;
        const state = { timer: 0, callback, after: delay, args, isRepeat, isRefed, numbers };
        timeouts.set(this, state);
        constructTimer(state);
      }

      refresh(): this {
        const state = stateOf(this);
        clearTimer(state);
        constructTimer(state);
        return this;
      }

      unref(): this {
        // A no-op in workerd too, but for hasRef().
        stateOf(this).isRefed = false;
        return this;
      }

      ref(): this {
        stateOf(this).isRefed = true;
        return this;
      }

      hasRef(): boolean {
        return stateOf(this).isRefed;
      }

      close(): this {
        clearTimer(stateOf(this));
        return this;
      }

      [DISPOSE](): void {
        clearTimer(stateOf(this));
      }

      [Symbol.toPrimitive](): number {
        return stateOf(this).timer;
      }
    },
  })[0];
  const validateCallback = (callback: unknown): ((...args: unknown[]) => unknown) => {
    if (typeof callback !== "function")
      throw invalidArgType("callback", "of type function", callback);
    return callback as (...args: unknown[]) => unknown;
  };
  // A Timeout, or a number (not as text); a handle of the host's own (Node's node:timers on
  // Node, where workerd's gives these Timeouts) is the host's to clear.
  const clear =
    (repeat: boolean) =>
    (timer?: unknown): void => {
      if (timer instanceof Timeout) clearTimer(stateOf(timer));
      else if (typeof timer === "number" || (typeof timer === "object" && timer !== null)) {
        if (repeat) numbers.clearInterval(timer);
        else numbers.clearTimeout(timer);
      }
    };
  const setTimeout = (callback: unknown, delay?: unknown, ...args: unknown[]): WorkerdTimeout =>
    new Timeout(validateCallback(callback), delay, args, false, true);
  Object.defineProperty(setTimeout, PROMISIFY, {
    value: promisedSetTimeout((callback, delay) => new Timeout(callback, delay, [], false, true)),
  });
  return {
    setTimeout,
    setInterval: (callback: unknown, repeat?: unknown, ...args: unknown[]): WorkerdTimeout =>
      new Timeout(validateCallback(callback), repeat, args, true, true),
    clearTimeout: clear(false),
    clearInterval: clear(true),
    Timeout,
  };
}

/** timers/promises' `setTimeout()`, as workerd's internal_timers_promises.ts has it. */
function promisedSetTimeout(
  start: (callback: () => void, delay: unknown) => object,
): (delay?: unknown, value?: unknown, options?: unknown) => Promise<unknown> {
  return async function setTimeout(delay?: unknown, value?: unknown, options: unknown = {}) {
    if (delay !== undefined && typeof delay !== "number")
      throw invalidArgType("delay", "of type number", delay);
    if (options === null || Array.isArray(options) || typeof options !== "object")
      throw invalidArgType("options", "of type object", options);
    const { signal, ref } = options as { signal?: unknown; ref?: unknown };
    if (
      signal !== undefined &&
      (signal === null || typeof signal !== "object" || !("aborted" in signal))
    )
      throw invalidArgType("options.signal", "an instance of AbortSignal", signal);
    // The `ref` option does nothing, but must be a boolean.
    if (ref !== undefined && typeof ref !== "boolean")
      throw invalidArgType("options.ref", "of type boolean", ref);
    const aborts = signal as AbortSignal | undefined;
    if (aborts?.aborted) throw abortError(aborts.reason);
    return new Promise((resolve, reject) => {
      let onCancel: (() => void) | undefined;
      const timer = start(() => {
        resolve(value);
        if (onCancel) aborts?.removeEventListener("abort", onCancel);
      }, delay ?? 1);
      if (aborts) {
        onCancel = () => {
          clearTimer(stateOf(timer));
          reject(abortError(aborts.reason));
        };
        aborts.addEventListener("abort", onCancel, { once: true });
      }
    });
  };
}

/**
 * node:internal/errors' ERR_INVALID_ARG_TYPE as workerd's internal_errors.ts makes it: a
 * TypeError with its `code`; `expected` is what the value "must be" ("of type function", "an
 * instance of AbortSignal"), and `Received …` words the value as its invalidArgTypeHelper does.
 */
export function invalidArgType(name: string, expected: string, actual: unknown): TypeError {
  const subject = `"${name}" ${name.includes(".") ? "property" : "argument"}`;
  const error = new Error(`The ${subject} must be ${expected}.${received(actual)}`) as Error & {
    code: string;
  };
  error.code = "ERR_INVALID_ARG_TYPE";
  error.name = "TypeError";
  Object.setPrototypeOf(error, TypeError.prototype);
  error.toString = function (this: Error & { code: string }) {
    return `${this.name} [${this.code}]: ${this.message}`;
  };
  return error as TypeError;
}

/** node:internal/errors' AbortError, as workerd's: `The operation was aborted`, its `cause`. */
const AbortError = Object.values({
  AbortError: class extends Error {
    code: string;
    constructor(message = "The operation was aborted", options?: ErrorOptions) {
      super(message, options);
      this.code = "ABORT_ERR";
      this.name = "AbortError";
    }
  },
})[0];
function abortError(reason: unknown): Error {
  return new AbortError(undefined, { cause: reason });
}

// invalidArgTypeHelper's wording of a value.
function received(input: unknown): string {
  if (input == null) return ` Received ${input}`;
  if (typeof input === "function" && input.name) return ` Received function ${input.name}`;
  if (typeof input === "object") {
    const name = (input as { constructor?: { name?: string } }).constructor?.name;
    return name ? ` Received an instance of ${name}` : " Received [Object: null prototype] {}";
  }
  let inspected = inspectPrimitive(input);
  if (inspected.length > 25) inspected = `${inspected.slice(0, 25)}...`;
  return ` Received type ${typeof input} (${inspected})`;
}

/** node:util's inspect() of a primitive or an unnamed function. */
function inspectPrimitive(value: unknown): string {
  if (typeof value === "string") return inspectString(value);
  if (typeof value === "number") return Object.is(value, -0) ? "-0" : String(value);
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "function")
    return Function.prototype.toString.call(value).startsWith("class")
      ? "[class (anonymous)]"
      : "[Function (anonymous)]";
  return String(value);
}

/** node:util's quoting of a string (internal_inspect.ts's strEscape). */
function inspectString(text: string): string {
  let quote = "'";
  if (text.includes("'")) {
    if (!text.includes('"')) quote = '"';
    else if (!text.includes("`") && !text.includes("${")) quote = "`";
  }
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const point = text.charCodeAt(i);
    if (
      (point === 39 && quote === "'") ||
      point === 92 ||
      point < 32 ||
      (point > 126 && point < 160)
    )
      out += escapeOf(point);
    else if (point >= 0xd800 && point <= 0xdfff) {
      const next = text.charCodeAt(i + 1);
      if (point <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        out += text.slice(i, i + 2);
        i++;
      } else out += `\\u${point.toString(16)}`;
    } else out += text[i];
  }
  return `${quote}${out}${quote}`;
}

// internal_inspect.ts's `meta` table.
function escapeOf(point: number): string {
  switch (point) {
    case 8:
      return "\\b";
    case 9:
      return "\\t";
    case 10:
      return "\\n";
    case 12:
      return "\\f";
    case 13:
      return "\\r";
    case 39:
      return "\\'";
    case 92:
      return "\\\\";
    default:
      return `\\x${point.toString(16).toUpperCase().padStart(2, "0")}`;
  }
}
