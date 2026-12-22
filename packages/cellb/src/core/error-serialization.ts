/**
 * Errors as workerd serializes them (jsg/ser.c++), in the mode a Worker's compatibility settings
 * choose: `enhanced_error_serialization` (on from 2026-04-21; `legacy_error_serialization` turns
 * it off) or V8's own error encoding. The writer's mode decides; a reader reads both.
 *
 * - **Legacy** (V8's `WriteJSError`): the prototype by name among EvalError, RangeError,
 *   ReferenceError, SyntaxError, TypeError and URIError (anything else is an Error), the message,
 *   the stack and the cause; other own properties stay behind.
 * - **Enhanced** (a workerd host object): the kind by name among Error, TypeError, RangeError,
 *   ReferenceError, SyntaxError, EvalError, URIError, AggregateError and SuppressedError (any other
 *   name is an Error with that name as an own, enumerable property), the message, and every other
 *   own property (`stack`, `cause`, `errors`, a `code`…) as an own, enumerable data property.
 *   A JS RPC call drops the sender's stack (worker-rpc.c++ reads without `preserveStackInErrors`).
 * - A DOMException is workerd's in both: its name, message and own stack; with enhanced
 *   serialization, its other own properties too.
 *
 * Values cross through the realm's `structuredClone` (V8's encoding); the errors workerd encodes
 * otherwise are taken out first and put back as copies (cloneValue).
 */

import { unserializableMessage, unserializableType } from "./unserializable.js";

/** The kinds workerd's enhanced serialization keeps (jsg/ser.c++'s ErrorTag, from 1). */
export const ERROR_KINDS = [
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "WasmCompileError",
  "WasmLinkError",
  "WasmRuntimeError",
  "WasmSuspendError",
  "EvalError",
  "URIError",
  "AggregateError",
  "SuppressedError",
] as const;

/** The types a thrown error keeps across JS RPC (jsg/util.h's JS_ERROR_TYPES), in their order. */
const TUNNELED = [
  "Error",
  "RangeError",
  "TypeError",
  "SyntaxError",
  "ReferenceError",
  "CompileError",
  "LinkError",
  "RuntimeError",
  "SuspendError",
  "AggregateError",
  "SuppressedError",
  "URIError",
  "EvalError",
  "DOMException",
] as const;

const g = globalThis as Record<string, any>;

/** Whether V8 encodes `v` as an error (a native error: its prototype chain is no guide). */
export function isNativeError(v: unknown): v is Error {
  if (!v || typeof v !== "object") return false;
  if (typeof (Error as { isError?: (v: unknown) => boolean }).isError === "function")
    return (Error as unknown as { isError(v: unknown): boolean }).isError(v) && !isDomException(v);
  return Object.prototype.toString.call(v) === "[object Error]" || v instanceof Error;
}

export function isDomException(v: unknown): v is DOMException {
  return typeof DOMException !== "undefined" && v instanceof DOMException;
}

const own = { writable: true, enumerable: true, configurable: true } as const;
const hidden = { writable: true, enumerable: false, configurable: true } as const;

/** A new error of a workerd kind (`v8::Exception::X(message)`: no `errors`, `error`…). */
function errorOfKind(kind: string, message: string): Error {
  switch (kind) {
    case "WasmCompileError":
    case "WasmLinkError":
    case "WasmRuntimeError":
    case "WasmSuspendError":
    case "CompileError":
    case "LinkError":
    case "RuntimeError":
    case "SuspendError": {
      const Ctor = g.WebAssembly?.[kind.replace(/^Wasm/, "")] ?? Error;
      return new Ctor(message);
    }
    case "AggregateError": {
      const e = new AggregateError([], message);
      delete (e as { errors?: unknown }).errors;
      return e;
    }
    case "SuppressedError": {
      const Ctor = g.SuppressedError;
      if (typeof Ctor !== "function") return new Error(message);
      const e = new Ctor(undefined, undefined, message);
      delete e.error;
      delete e.suppressed;
      return e;
    }
    default:
      return new ((g[kind] as ErrorConstructor | undefined) ?? Error)(message);
  }
}

/** A stack as a fresh error's: its header line alone (no frames of the host that made it). */
function freshStack(e: Error): void {
  let header: string;
  try {
    header = Error.prototype.toString.call(e);
  } catch {
    return;
  }
  setStack(e, header);
}

/**
 * Sets an error's stack where V8 keeps it, an own accessor: through it when the error has one,
 * else (a browser's DOMException captures no stack) as a new one, as workerd's DOMException has.
 */
function setStack(e: object, value: unknown): void {
  if (Object.hasOwn(e, "stack")) {
    try {
      (e as { stack?: unknown }).stack = value;
    } catch {}
    return;
  }
  let stack = value;
  Object.defineProperty(e, "stack", {
    get: () => stack,
    set: (v) => {
      stack = v;
    },
    enumerable: false,
    configurable: true,
  });
}

/**
 * workerd's `DOMException` (V8's own): one made with `new` captures the stack it was made on, as
 * an error does. A browser's captures none (Chromium); this one does, through
 * `Error.captureStackTrace`. It is a Proxy of the realm's (so `instanceof`, the prototype and the
 * static members are the realm's), or the realm's itself where that one captures a stack already
 * (Node, Firefox) or the engine cannot capture one.
 */
export function workersDOMException(
  Native: typeof DOMException | undefined = g.DOMException,
): typeof DOMException | undefined {
  const capture = (Error as { captureStackTrace?: (o: object, fn?: unknown) => void })
    .captureStackTrace;
  if (typeof Native !== "function" || typeof capture !== "function") return Native;
  try {
    if (typeof (new Native() as { stack?: unknown }).stack === "string") return Native;
  } catch {
    return Native;
  }
  const handler: ProxyHandler<typeof DOMException> = {
    construct(target, args, newTarget) {
      const e = Reflect.construct(target, args, newTarget);
      // The frames from the code that made it on (the trap's own and above left out).
      capture.call(Error, e, handler.construct);
      return e;
    },
  };
  return new Proxy(Native, handler);
}

const dataCloneError = (message: string) => new DOMException(message, "DataCloneError");

/** Throws workerd's DataCloneError for an object of a workerd type that does not serialize. */
function refuseUnserializable(v: object): void {
  const type = unserializableType(v);
  if (type !== undefined) throw dataCloneError(unserializableMessage(type));
}

/**
 * The parts of an error enhanced serialization writes (jsg/ser.c++'s Serializer): its name (when
 * no known kind's), message and other own string-keyed properties, read through getters.
 */
export function enhancedParts(e: Error) {
  const name = (e as { name?: unknown }).name;
  const kindIndex = ERROR_KINDS.indexOf(String(name) as (typeof ERROR_KINDS)[number]);
  const props: [string, unknown][] = [];
  for (const k of Object.getOwnPropertyNames(e)) {
    if (k === "name" || k === "message" || /^(0|[1-9]\d*)$/.test(k)) continue;
    props.push([k, (e as unknown as Record<string, unknown>)[k]]);
  }
  return {
    kind: kindIndex < 0 ? undefined : ERROR_KINDS[kindIndex],
    name,
    message: e.message,
    props,
  };
}

/** An error rebuilt from enhanced serialization's parts (jsg/ser.c++'s Deserializer). */
export function fromEnhancedParts(
  parts: { kind?: string; name: unknown; message: unknown; props: [string, unknown][] },
  preserveStack: boolean,
): Error {
  if (typeof parts.message !== "string")
    throw dataCloneError("Deserialization failed: error message is not a string");
  const e = errorOfKind(parts.kind ?? "Error", parts.message);
  if (parts.kind === undefined) Object.defineProperty(e, "name", { ...own, value: parts.name });
  if (!preserveStack) freshStack(e);
  for (const [k, v] of parts.props) {
    if (k === "stack" && !preserveStack) continue;
    Object.defineProperty(e, k, { ...own, value: v });
  }
  return e;
}

/** A DOMException as workerd reads it: name, message, stack (when kept), own properties. */
export function domExceptionOf(
  name: string,
  message: string,
  stack: { value: unknown } | undefined,
  props: [string, unknown][],
): DOMException {
  const e = new DOMException(message, name);
  if (stack) Object.defineProperty(e, "stack", { ...hidden, value: stack.value });
  else freshStack(e as unknown as Error);
  for (const [k, v] of props) Object.defineProperty(e, k, { ...own, value: v });
  return e;
}

function domParts(e: DOMException, enhanced: boolean) {
  const stack = Object.hasOwn(e, "stack") ? { value: (e as { stack?: unknown }).stack } : undefined;
  const props: [string, unknown][] = [];
  if (enhanced)
    for (const k of Object.getOwnPropertyNames(e))
      if (k !== "stack" && !/^(0|[1-9]\d*)$/.test(k))
        props.push([k, (e as unknown as Record<string, unknown>)[k]]);
  return { name: e.name, message: e.message, stack, props };
}

/**
 * An error sent in a JS RPC call's arguments or result, as the receiver gets it: copied in the
 * sender's mode, without the sender's stack where workerd drops it (an enhanced error's, a
 * DOMException's). `crossValue` copies what the error holds (functions become stubs, as workerd's
 * RPC serializes them); `copyLegacy` is V8's own encoding (the realm's structuredClone).
 */
export function rpcError(
  e: Error | DOMException,
  enhanced: boolean,
  crossValue: (v: unknown) => unknown,
  copyLegacy: (v: unknown) => unknown,
): unknown {
  if (isDomException(e)) {
    const parts = domParts(e, enhanced);
    return domExceptionOf(
      parts.name,
      parts.message,
      undefined,
      parts.props.map(([k, v]) => [k, crossValue(v)]),
    );
  }
  if (!enhanced) return copyLegacy(e);
  const parts = enhancedParts(e as Error);
  return fromEnhancedParts(
    {
      ...parts,
      name: parts.kind === undefined ? crossValue(parts.name) : parts.name,
      props: parts.props.map(([k, v]) => [k, crossValue(v)]),
    },
    false,
  );
}

/**
 * What a caller gets for what a JS RPC callee threw (workerd's tunneled exceptions,
 * jsg/util.c++): with enhanced serialization the thrown object itself, copied without its stack;
 * else, and for a DOMException or a value that is no object, a new error built from the thrown
 * value's description ("TypeError: boom", "Error: MyError: boom", "Error: #<Object>"): its type
 * when workerd tunnels it, the rest as message. Either is marked `remote`.
 *
 * A Durable Object's `durableObjectId` (`extra`) reaches the caller two ways in workerd
 * (worker-rpc.c++): set on the thrown object itself before it is serialized, so only an enhanced
 * copy carries it (a call on the object's stub); and, for a call into an RpcTarget or a function
 * the object sent (`inEveryMode`), also as the exception's detail, which marks whatever error the
 * caller gets.
 *
 * workerd also attaches the id of the Durable Object whose code makes a JS RPC call to the
 * exception itself when the callee's event starts in that code (`detailId`): a facet's started
 * already, which its parent's call reaches at once (getCurrentDurableObjectId() is the caller's
 * then); the caller sets it after `remote`, in either mode.
 *
 * An object that was reset (`durableObjectReset`: its blockConcurrencyWhile() callback or its
 * constructor threw, its code called abort()) fails its callers with what broke it, marked as
 * workerd's `addAdditionalInfo` marks a `broken.` exception, after `remote`; such an error is
 * `remote` only when a fetch() brought it back from the object, not when a JS RPC call or a stub
 * that is broken already gives it (`remote: false`).
 */
export function thrownAcrossRpc(
  thrown: unknown,
  enhanced: boolean,
  crossValue: (v: unknown) => unknown,
  extra: ThrownAcrossRpcOptions = {},
): unknown {
  const id = extra.durableObjectId;
  const remote = extra.remote ?? true;
  const mark = (e: object) => {
    if (remote) Object.defineProperty(e, "remote", { ...own, value: true });
    if (extra.durableObjectReset)
      Object.defineProperty(e, "durableObjectReset", { ...own, value: true });
  };
  // in place when the copy has it already
  const detail = (e: object) => {
    if (extra.detailId !== undefined)
      Object.defineProperty(e, "durableObjectId", { ...own, value: extra.detailId });
  };
  if (
    enhanced &&
    thrown !== null &&
    (typeof thrown === "object" || typeof thrown === "function") &&
    !isDomException(thrown)
  ) {
    let copy: unknown;
    try {
      copy = crossValue(thrown);
    } catch {
      copy = undefined; // a value enhanced serialization refuses: workerd sends its description
    }
    if (copy !== null && typeof copy === "object") {
      // In workerd's order: the id is the thrown object's before it is copied, `remote` the
      // caller's addition.
      if (id !== undefined) Object.defineProperty(copy, "durableObjectId", { ...own, value: id });
      mark(copy);
      detail(copy);
      return copy;
    }
  }
  const e = fromDescription(thrown);
  mark(e);
  if (id !== undefined && extra.inEveryMode)
    Object.defineProperty(e, "durableObjectId", { ...own, value: id });
  detail(e);
  return e;
}

/** How an error crossing JS RPC is marked (thrownAcrossRpc). */
export interface ThrownAcrossRpcOptions {
  /** The Durable Object's id the error names (see thrownAcrossRpc). */
  durableObjectId?: string;
  /** The id marks the error in either mode (a call into what the object sent). */
  inEveryMode?: boolean;
  /** Whether the error is marked `remote` (default true). */
  remote?: boolean;
  /** The object was reset: the error is marked `durableObjectReset`. */
  durableObjectReset?: boolean;
  /** The calling object's id, attached to the exception (see thrownAcrossRpc). */
  detailId?: string;
}

/** V8's description of a thrown value (`kj::str(handle)`: NoSideEffectsToString). */
function describeThrown(v: unknown): string {
  if (isDomException(v)) return `${v.name}: ${v.message}`;
  if (v !== null && typeof v === "object") {
    if (isNativeError(v)) {
      const data = (k: string) => {
        for (let o: object | null = v; o; o = Object.getPrototypeOf(o)) {
          const d = Object.getOwnPropertyDescriptor(o, k);
          if (d) return "value" in d ? d.value : undefined;
        }
        return undefined;
      };
      const name = data("name") === undefined ? "Error" : String(data("name"));
      const message = data("message") === undefined ? "" : String(data("message"));
      if (!name) return message;
      if (!message) return name;
      return `${name}: ${message}`;
    }
    return Array.isArray(v)
      ? `#<Array>`
      : `#<${Object.getPrototypeOf(v)?.constructor?.name ?? "Object"}>`;
  }
  if (typeof v === "symbol") return v.toString();
  return String(v);
}

/** The error a tunneled description becomes (jsg/util.c++'s makeInternalError & co.). */
function fromDescription(thrown: unknown): Error {
  if (isDomException(thrown))
    return domExceptionOf(thrown.name, thrown.message, undefined, []) as unknown as Error;
  const text = describeThrown(thrown);
  const type =
    typeof thrown === "object" && thrown !== null && isNativeError(thrown)
      ? TUNNELED.find((t) => t !== "DOMException" && (text === t || text.startsWith(`${t}:`)))
      : undefined;
  const message = type ? text.slice(type.length).replace(/^:\s*/, "") : text;
  const e = errorOfKind(type ?? "Error", message);
  freshStack(e);
  return e;
}

/**
 * A structured clone as workerd's (`structuredClone()`, Durable Object storage, a WebSocket's
 * attachment, a V8 queue message): errors in the mode's encoding, their stacks kept.
 */
export function cloneValue(
  value: unknown,
  enhanced: boolean,
  options?: StructuredSerializeOptions,
): unknown {
  if (!holdsErrors(value, enhanced)) return structuredClone(value, options);
  // The errors are taken out (each a marker holding its parts), the rest goes through the
  // realm's structuredClone in one piece (shared references, cycles and transfers kept), and
  // the copies of the errors are put back where the markers came out.
  const markers = new Map<object, ErrorMarker>();
  const skeleton = new Map<object, unknown>();
  const strip = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return v;
    const done = skeleton.get(v);
    if (done !== undefined) return done;
    refuseUnserializable(v);
    if (isDomException(v) || (enhanced && isNativeError(v))) {
      const marker = { parts: undefined as unknown } as ErrorMarker;
      skeleton.set(v, marker);
      markers.set(marker, marker);
      if (isDomException(v)) {
        const parts = domParts(v, enhanced);
        marker.dom = true;
        marker.parts = {
          ...parts,
          stack: parts.stack ? { value: strip(parts.stack.value) } : undefined,
          props: parts.props.map(([k, x]) => [k, strip(x)]),
        };
      } else {
        const parts = enhancedParts(v as Error);
        marker.parts = {
          ...parts,
          name: strip(parts.name),
          message: strip(parts.message),
          props: parts.props.map(([k, x]) => [k, strip(x)]),
        };
      }
      return marker;
    }
    if (Array.isArray(v)) {
      const out: unknown[] = new Array(v.length);
      skeleton.set(v, out);
      for (const k of Object.keys(v))
        (out as unknown as Record<string, unknown>)[k] = strip(
          (v as unknown as Record<string, unknown>)[k],
        );
      return out;
    }
    if (v instanceof Map) {
      const out = new Map();
      skeleton.set(v, out);
      for (const [k, x] of v) out.set(strip(k), strip(x));
      return out;
    }
    if (v instanceof Set) {
      const out = new Set();
      skeleton.set(v, out);
      for (const x of v) out.add(strip(x));
      return out;
    }
    if (isOrdinaryObject(v)) {
      const out: Record<string, unknown> = {};
      skeleton.set(v, out);
      for (const k of Object.keys(v)) out[k] = strip((v as Record<string, unknown>)[k]);
      return out;
    }
    skeleton.set(v, v);
    return v;
  };
  const stripped = strip(value);
  const cloned = structuredClone(stripped, options);
  // Walk the skeleton and its clone side by side: a marker's clone becomes the error's copy.
  const restored = new Map<unknown, unknown>();
  const put = (s: unknown, c: unknown): unknown => {
    if (s === null || typeof s !== "object") return c;
    if (restored.has(c)) return restored.get(c);
    const marker = markers.get(s);
    if (marker) {
      const parts = (c as ErrorMarker).parts as Record<string, any>;
      const sp = marker.parts as Record<string, any>;
      let e: unknown;
      if (marker.dom) {
        const copy = domExceptionOf(parts.name, parts.message, undefined, []);
        restored.set(c, copy);
        if (parts.stack)
          Object.defineProperty(copy, "stack", {
            ...hidden,
            value: put(sp.stack.value, parts.stack.value),
          });
        for (const [i, [k, x]] of (parts.props as [string, unknown][]).entries())
          Object.defineProperty(copy, k, { ...own, value: put(sp.props[i][1], x) });
        e = copy;
      } else {
        // The error first (what it holds may refer back to it), then its properties.
        const copy = fromEnhancedParts(
          {
            kind: parts.kind,
            name: put(sp.name, parts.name),
            message: put(sp.message, parts.message),
            props: [],
          },
          true,
        );
        restored.set(c, copy);
        for (const [i, [k, x]] of (parts.props as [string, unknown][]).entries())
          Object.defineProperty(copy, k, { ...own, value: put(sp.props[i][1], x) });
        e = copy;
      }
      return e;
    }
    restored.set(c, c);
    if (Array.isArray(s)) {
      for (const k of Object.keys(s))
        (c as Record<string, unknown>)[k] = put(
          (s as unknown as Record<string, unknown>)[k],
          (c as Record<string, unknown>)[k],
        );
    } else if (s instanceof Map) {
      const entries = [...(c as Map<unknown, unknown>)];
      const sEntries = [...s];
      (c as Map<unknown, unknown>).clear();
      for (const [i, [k, x]] of entries.entries())
        (c as Map<unknown, unknown>).set(put(sEntries[i][0], k), put(sEntries[i][1], x));
    } else if (s instanceof Set) {
      const items = [...(c as Set<unknown>)];
      const sItems = [...s];
      (c as Set<unknown>).clear();
      for (const [i, x] of items.entries()) (c as Set<unknown>).add(put(sItems[i], x));
    } else if (isOrdinaryObject(s) && !markers.has(s)) {
      for (const k of Object.keys(s))
        (c as Record<string, unknown>)[k] = put(
          (s as Record<string, unknown>)[k],
          (c as Record<string, unknown>)[k],
        );
    }
    return c;
  };
  return put(stripped, cloned);
}

interface ErrorMarker {
  dom?: boolean;
  parts: unknown;
}

/** An object V8 serializes by its own enumerable properties (no built-in of its own kind). */
function isOrdinaryObject(v: object): boolean {
  const tag = Object.prototype.toString.call(v);
  return tag === "[object Object]" && typeof v !== "function";
}

/**
 * Whether `value` holds an error this mode encodes otherwise than the realm's structuredClone.
 * Throws workerd's DataCloneError when it holds an object of a workerd type that does not
 * serialize (`Cloudflare`), first in the order the realm's would reach it.
 */
function holdsErrors(value: unknown, enhanced: boolean): boolean {
  const seen = new Set<object>();
  const visit = (v: unknown): boolean => {
    if (v === null || typeof v !== "object" || seen.has(v)) return false;
    seen.add(v);
    refuseUnserializable(v);
    if (isDomException(v)) return true;
    if (isNativeError(v)) {
      if (enhanced) return true;
      // V8 writes an error's cause: look into it.
      return visit((v as { cause?: unknown }).cause);
    }
    if (Array.isArray(v)) return v.some(visit);
    if (v instanceof Map) {
      for (const [k, x] of v) if (visit(k) || visit(x)) return true;
      return false;
    }
    if (v instanceof Set) {
      for (const x of v) if (visit(x)) return true;
      return false;
    }
    if (isOrdinaryObject(v))
      return Object.keys(v).some((k) => visit((v as Record<string, unknown>)[k]));
    return false;
  };
  return visit(value);
}

/** The realm's structuredClone in a Worker's mode: what its global `structuredClone` is. */
export function structuredCloneFor(
  enhanced: boolean,
): (value: unknown, options?: StructuredSerializeOptions) => any {
  return (value, options) => cloneValue(value, enhanced, options);
}
