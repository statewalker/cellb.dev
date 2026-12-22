/**
 * workerd's `AbortController` and `AbortSignal` for Worker code, over the host's: a signal aborted
 * without a reason holds workerd's (`DOMException` AbortError "The operation was aborted", which
 * holds `retryable: true`), `AbortSignal.timeout()` workerd's TimeoutError; and the value a
 * Fetcher's call rejects with when its signal aborts while it waits (`tunneledAbort`): workerd
 * turns the reason into a kj exception and back, so a waiting call gets a copy, an Error for what
 * is no error (statewalker/cellb.dev#532's follow-ups).
 */

const HostAbortController = globalThis.AbortController;
const HostAbortSignal = globalThis.AbortSignal;
const hostSetTimeout = globalThis.setTimeout;

/**
 * Signals aborted with workerd's own reason (none given, a timeout): their kj exception is
 * DISCONNECTED, which a waiting call's rejection keeps as `retryable`.
 */
const disconnected = new WeakSet<AbortSignal>();

/** The signals an `AbortSignal.any()` signal follows. */
const sourcesOf = new WeakMap<AbortSignal, readonly AbortSignal[]>();

/** The signal a host Request's own signal follows: the one the Request was made with. */
const followed = new WeakMap<AbortSignal, AbortSignal>();

/**
 * Notes that `signal`, a host Request's, follows `source`, the signal the Request was given:
 * workerd's Request holds that very signal, so a call it makes aborts as the given one's would.
 */
export function followsSignal(signal: AbortSignal, source: AbortSignal): void {
  if (signal !== source) followed.set(signal, source);
}

/** An error with workerd's `retryable` property, as jsg sets it on a DISCONNECTED exception. */
function retryable<E extends object>(e: E): E {
  (e as { retryable?: boolean }).retryable = true;
  return e;
}

/** workerd's reason for a signal aborted without one (basics.c++'s `abortException`). */
const defaultReason = (): DOMException =>
  retryable(new DOMException("The operation was aborted", "AbortError"));

/** workerd's reason for `AbortSignal.timeout()`. */
const timeoutReason = (): DOMException =>
  retryable(new DOMException("The operation was aborted due to timeout", "TimeoutError"));

/** workerd's `AbortController`: `abort()` (or `abort(undefined)`) gives workerd's reason. */
export class WorkersAbortController extends HostAbortController {
  override abort(reason?: unknown): void {
    if (reason !== undefined || this.signal.aborted) {
      super.abort(reason);
      return;
    }
    disconnected.add(this.signal);
    super.abort(defaultReason());
  }
}
Object.defineProperty(WorkersAbortController, "name", { value: "AbortController" });

/** workerd's static members of `AbortSignal`, over the host's signals. */
const statics = {
  abort(reason?: unknown): AbortSignal {
    if (reason !== undefined) return HostAbortSignal.abort(reason);
    const signal = HostAbortSignal.abort(defaultReason());
    disconnected.add(signal);
    return signal;
  },
  timeout(ms: number): AbortSignal {
    const controller = new HostAbortController();
    const timer = hostSetTimeout(() => {
      disconnected.add(controller.signal);
      controller.abort(timeoutReason());
    }, Number(ms));
    // A pending timeout does not keep a Node host alive (as the host's own does not).
    (timer as { unref?: () => void }).unref?.();
    return controller.signal;
  },
  any(signals: Iterable<AbortSignal>): AbortSignal {
    const list = [...signals];
    const signal = HostAbortSignal.any(list);
    sourcesOf.set(signal, list);
    return signal;
  },
};

/**
 * workerd's `AbortSignal`: the host's class (its instances, `instanceof`, its prototype), with
 * workerd's `abort()`, `timeout()` and `any()`.
 */
export const WorkersAbortSignal: typeof AbortSignal = new Proxy(HostAbortSignal, {
  get: (target, prop, receiver) =>
    Object.hasOwn(statics, prop)
      ? statics[prop as keyof typeof statics]
      : Reflect.get(target, prop, receiver),
});

/** Whether `signal` was aborted with workerd's own reason, itself or through a signal it follows. */
function isDisconnected(signal: AbortSignal): boolean {
  if (disconnected.has(signal)) return true;
  const source = followed.get(signal);
  const sources = source ? [source] : sourcesOf.get(signal);
  return !!sources?.some((s) => s.aborted && s.reason === signal.reason && isDisconnected(s));
}

/** The value of `key` found as a data property along `o`'s prototypes (V8's GetDataProperty). */
function dataProperty(o: object, key: PropertyKey): unknown {
  for (let p: object | null = o; p; p = Object.getPrototypeOf(p)) {
    const d = Object.getOwnPropertyDescriptor(p, key);
    if (d) return "value" in d ? d.value : undefined;
  }
  return undefined;
}

const isError = (o: object): boolean =>
  typeof (Error as { isError?: (v: unknown) => boolean }).isError === "function"
    ? (Error as unknown as { isError: (v: unknown) => boolean }).isError(o)
    : o instanceof Error;

/** V8's class name of an object that names no constructor (`[object Array]`). */
function builtinTag(o: object): string {
  if (Array.isArray(o)) return "Array";
  for (const [C, tag] of [
    [Date, "Date"],
    [RegExp, "RegExp"],
    [Boolean, "Boolean"],
    [Number, "Number"],
    [String, "String"],
  ] as const)
    if (o instanceof C) return tag;
  return isError(o) ? "Error" : "Object";
}

/**
 * `v` as V8 describes it without running JavaScript (`ToDetailString`, which jsg's `kj::str` of a
 * value uses): an error as `name: message`, an object whose `toString` is Object's as
 * `#<Constructor>`, any other object as `[object Tag]`, a primitive as its string.
 */
function detailString(v: unknown): string {
  if (typeof v === "function") return Function.prototype.toString.call(v);
  if (v === null || typeof v !== "object") return String(v);
  const stringify = dataProperty(v, "toString");
  if (isError(v) || stringify === Error.prototype.toString) {
    const name = dataProperty(v, "name");
    const message = dataProperty(v, "message");
    const n = typeof name === "string" ? name : "";
    const m = typeof message === "string" ? message : "";
    return n === "" ? m : m === "" ? n : `${n}: ${m}`;
  }
  if (stringify === Object.prototype.toString) {
    const ctor = dataProperty(v, "constructor");
    const name = typeof ctor === "function" ? dataProperty(ctor, "name") : undefined;
    if (typeof name === "string" && name !== "") return `#<${name}>`;
  }
  const tag = dataProperty(v, Symbol.toStringTag);
  return `[object ${typeof tag === "string" ? tag : builtinTag(v)}]`;
}

const wasmError = (name: string) => (message: string) => {
  const wasm = (globalThis as unknown as { WebAssembly?: Record<string, unknown> }).WebAssembly;
  const C = wasm?.[name] as (new (message: string) => Error) | undefined;
  return typeof C === "function" ? new C(message) : new Error(message);
};

/** The error types a tunneled error names, in jsg's order (`JS_ERROR_TYPES`): the first prefix wins. */
const ERROR_TYPES: readonly (readonly [string, (message: string) => Error])[] = [
  ["Error", (m) => new Error(m)],
  ["RangeError", (m) => new RangeError(m)],
  ["TypeError", (m) => new TypeError(m)],
  ["SyntaxError", (m) => new SyntaxError(m)],
  ["ReferenceError", (m) => new ReferenceError(m)],
  ["CompileError", wasmError("CompileError")],
  ["LinkError", wasmError("LinkError")],
  ["RuntimeError", wasmError("RuntimeError")],
  ["SuspendError", wasmError("SuspendError")],
  ["AggregateError", (m) => new AggregateError([], m)],
  [
    "SuppressedError",
    (m) => {
      const C = (globalThis as { SuppressedError?: new (...a: unknown[]) => Error })
        .SuppressedError;
      return C ? new C(undefined, undefined, m) : new Error(m);
    },
  ],
  ["URIError", (m) => new URIError(m)],
  ["EvalError", (m) => new EvalError(m)],
];

/** jsg's `trimErrorMessage`: what follows `:` and its spaces, else nothing. */
function trimmed(rest: string): string {
  if (!rest.startsWith(":")) return "";
  return rest.slice(1).replace(/^ +/, "");
}

/**
 * The JS value workerd makes again from a kj exception's description (jsg's
 * `decodeTunneledException`, untrusted: the serialized original is not used): a DOMException of
 * its name, else the first JS error type it starts with, its message after the colon.
 */
function decoded(description: string): unknown {
  let rest = description;
  if (rest.startsWith("DOMException(")) {
    rest = rest.slice("DOMException(".length);
    const close = rest.indexOf(")");
    if (close >= 0) return new DOMException(trimmed(rest.slice(close + 1)), rest.slice(0, close));
  }
  for (const [name, make] of ERROR_TYPES)
    if (rest.startsWith(name)) return make(trimmed(rest.slice(name.length)));
  return new Error("internal error");
}

/** Whether a description starts with the name of an error type jsg tunnels (or DOMException). */
const namesTunneledType = (s: string): boolean =>
  s.startsWith("DOMException") || ERROR_TYPES.some(([name]) => s.startsWith(name));

/**
 * What a Fetcher's call that waits rejects with when `signal` aborts (it waits for the answer,
 * drains a redirect, or reads the answer's body): workerd cancels the wait with the reason as a kj
 * exception (jsg's `tryUnwrap`: a DOMException by its name and message, any other value by
 * `detailString`, as `Error: …` unless that starts with an error type) and rejects with the JS
 * value made again from it, `retryable` for workerd's own reasons and a reason that says it is,
 * `overloaded` for one that says so. Before the call, the reason itself rejects it.
 */
export function tunneledAbort(signal: AbortSignal): unknown {
  const reason: unknown = signal.reason;
  const object = reason !== null && (typeof reason === "object" || typeof reason === "function");
  let description: string;
  let type: "disconnected" | "overloaded" | "failed" = isDisconnected(signal)
    ? "disconnected"
    : "failed";
  if (object && reason instanceof DOMException)
    description = `DOMException(${reason.name}): ${reason.message}`;
  else {
    const text = detailString(reason);
    description = !object ? `Error: ${text}` : namesTunneledType(text) ? text : `Error: ${text}`;
    if (object && type === "failed") {
      const flags = reason as { overloaded?: unknown; retryable?: unknown };
      if (flags.overloaded) type = "overloaded";
      else if (flags.retryable) type = "disconnected";
    }
  }
  const out = decoded(description);
  if (type === "disconnected") retryable(out as object);
  if (type === "overloaded") (out as { overloaded?: boolean }).overloaded = true;
  return out;
}
