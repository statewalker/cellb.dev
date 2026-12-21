import { type AnyValue, anyValue } from "./otlp.js";

/** An Error as a trace carries it (workerd's `tracing::ErrorInfo`). */
export interface ErrorInfo {
  name: string;
  message: string;
  stack?: string;
}

/**
 * `ErrorInfo::fromErrorProperties`: the stack without the `<name>: <message>` it starts with.
 */
export function errorInfoOf(e: unknown): ErrorInfo {
  const err = e as { name?: unknown; message?: unknown; stack?: unknown } | null;
  const isObject = typeof err === "object" && err !== null;
  const name = isObject && err.name != null ? String(err.name) : "Error";
  // An object without a message is V8's description of it (`#<Object>`), as workerd reports it.
  const message = isObject
    ? err.message != null
      ? String(err.message)
      : `#<${constructorName(err) ?? "Object"}>`
    : String(e);
  let stack = isObject && typeof err.stack === "string" ? err.stack : undefined;
  if (stack !== undefined) {
    if (stack.startsWith(name)) {
      stack = stack.slice(name.length);
      if (stack.startsWith(": ")) stack = stack.slice(2);
    }
    if (stack.startsWith(message)) {
      stack = stack.slice(message.length);
      if (stack.startsWith("\n")) stack = stack.slice(1);
    }
    if (stack === "") stack = undefined;
  }
  return { name, message, stack };
}

function constructorName(o: object): string | undefined {
  try {
    const name = (o as { constructor?: { name?: unknown } }).constructor?.name;
    return typeof name === "string" && name !== "" ? name : undefined;
  } catch {
    return undefined;
  }
}

// V8's IsNativeError: Errors of any realm (a loaded Worker's isolate too).
const isNativeError = (v: unknown): v is Error =>
  v instanceof Error || Object.prototype.toString.call(v) === "[object Error]";

/**
 * One console argument as workerd's console decorator writes it into a log's message (worker.c++):
 * null, numbers, booleans, strings, arrays, undefined, plain objects and objects with a `toJSON`
 * method as JSON (`undefined` and what JSON cannot spell as `null`); anything else as the JSON
 * string of `String(arg)`; `{}` when either throws.
 */
function argumentJson(arg: unknown): string {
  try {
    let json = false;
    if (
      arg === null ||
      arg === undefined ||
      typeof arg === "number" ||
      typeof arg === "boolean" ||
      typeof arg === "string" ||
      Array.isArray(arg)
    )
      json = true;
    if (typeof arg === "object" && arg !== null) {
      const proto = Object.getPrototypeOf(arg);
      if (proto === Object.prototype || proto === null) json = true;
      else if (typeof (arg as { toJSON?: unknown }).toJSON === "function") json = true;
    }
    if (json) return JSON.stringify(arg) ?? "null";
    return JSON.stringify(String(arg));
  } catch {
    return "{}";
  }
}

/** A log record's body: the JSON array of the arguments read back as an OTLP value (logs.rs). */
export function consoleBody(args: unknown[]): AnyValue {
  const message = `[${args.map(argumentJson).join(", ")}]`;
  try {
    return anyValue(JSON.parse(message)) ?? { string: message };
  } catch {
    return { string: message };
  }
}

/** The positional `cloudflare.log.error_info` of the arguments, or none without an Error. */
export function consoleErrors(args: unknown[]): (ErrorInfo | undefined)[] | undefined {
  if (!args.some(isNativeError)) return undefined;
  return args.map((a) => {
    if (!isNativeError(a)) return undefined;
    try {
      return errorInfoOf(a);
    } catch {
      return undefined;
    }
  });
}
