/**
 * Console arguments as workerd prints them: `workerd serve` writes each `console.*` call to its
 * stdout or stderr as Node's `util.format` would (workerd's console formats with its port of
 * Node's inspect, src/node/internal/internal_inspect.ts), and Miniflare relays those lines.
 * Ported here for what Worker code logs in the conformance scenarios: primitives, plain objects
 * and class instances, arrays, Maps, Sets, Dates, Errors and functions, with inspect's defaults
 * (depth 2, compact 3, breakLength 80, 100 array items). It runs the same in Node and in a
 * browser, where the scenarios' logs are captured too (test/console-format.test.ts compares it
 * with Node's own `util.format`).
 */

const BREAK_LENGTH = 80;
const COMPACT = 3;
const DEPTH = 2;
const MAX_ARRAY_LENGTH = 100;
const MAX_STRING_LENGTH = 10_000;
const MIN_LINE_LENGTH = 16;

const OBJECT_TYPE = 0;
const ARRAY_TYPE = 1;
const ARRAY_EXTRAS_TYPE = 2;

interface Context {
  indentationLvl: number;
  currentDepth: number;
  seen: unknown[];
}

const KEY = /^[a-zA-Z_][a-zA-Z_0-9]*$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the characters inspect escapes.
const ESCAPED = /[\x00-\x1f\x27\x5c\x7f-\x9f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the characters inspect escapes.
const ESCAPED_NO_QUOTE = /[\x00-\x1f\x5c\x7f-\x9f]/;
const CONTROL_NAMES: Record<number, string> = {
  8: "\\b",
  9: "\\t",
  10: "\\n",
  11: "\\x0B",
  12: "\\f",
  13: "\\r",
  39: "\\'",
  92: "\\\\",
};
const escapeCode = (code: number) =>
  CONTROL_NAMES[code] ??
  (code < 0x20 || (code >= 0x7f && code <= 0x9f)
    ? `\\x${code.toString(16).toUpperCase().padStart(2, "0")}`
    : String.fromCharCode(code));

/** A string as inspect quotes it: single quotes, else double, else backticks. */
function strEscape(str: string): string {
  let quote = "'";
  let test = ESCAPED;
  if (str.includes("'")) {
    if (!str.includes('"')) quote = '"';
    else if (!str.includes("`") && !str.includes("${")) quote = "`";
    if (quote !== "'") test = ESCAPED_NO_QUOTE;
  }
  if (!test.test(str)) return `${quote}${str}${quote}`;
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    const escapes =
      (code === 39 && quote === "'") || code === 92 || code < 32 || (code > 126 && code < 160);
    out += escapes ? escapeCode(code) : str[i];
  }
  return `${quote}${out}${quote}`;
}

function formatNumber(n: number): string {
  return Object.is(n, -0) ? "-0" : `${n}`;
}

function formatPrimitive(ctx: Context, value: unknown): string {
  if (typeof value === "string") {
    let trailer = "";
    if (value.length > MAX_STRING_LENGTH) {
      const remaining = value.length - MAX_STRING_LENGTH;
      value = value.slice(0, MAX_STRING_LENGTH);
      trailer = `... ${remaining} more character${remaining > 1 ? "s" : ""}`;
    }
    const s = value as string;
    if (s.length > MIN_LINE_LENGTH && s.length > BREAK_LENGTH - ctx.indentationLvl - 4)
      return (
        s
          .split(/(?<=\n)/)
          .map(strEscape)
          .join(` +\n${" ".repeat(ctx.indentationLvl + 2)}`) + trailer
      );
    return strEscape(s) + trailer;
  }
  if (typeof value === "number") return formatNumber(value);
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "symbol") return value.toString();
  return `${value}`;
}

/** The name of the first constructor up the prototype chain the value is an instance of. */
function constructorName(value: object): string | null {
  let obj: object | null = value;
  while (obj) {
    const descriptor = Object.getOwnPropertyDescriptor(obj, "constructor");
    if (
      descriptor !== undefined &&
      typeof descriptor.value === "function" &&
      descriptor.value.name !== "" &&
      value instanceof descriptor.value
    )
      return String(descriptor.value.name);
    obj = Object.getPrototypeOf(obj);
  }
  return null;
}

function getPrefix(ctorName: string | null, tag: string, fallback: string, size = ""): string {
  if (ctorName === null) {
    if (tag !== "" && fallback !== tag) return `[${fallback}${size}: null prototype] [${tag}] `;
    return `[${fallback}${size}: null prototype] `;
  }
  if (tag !== "" && ctorName !== tag) return `${ctorName}${size} [${tag}] `;
  return `${ctorName}${size} `;
}

const ctxStyle = (ctorName: string | null, tag: string) =>
  getPrefix(ctorName, tag, ctorName === null ? "Object" : "");

function keysOf(value: object): PropertyKey[] {
  const symbols = Object.getOwnPropertySymbols(value).filter((s) =>
    Object.prototype.propertyIsEnumerable.call(value, s),
  );
  return [...Object.keys(value), ...symbols];
}

function functionBase(value: (...args: unknown[]) => unknown, ctorName: string | null): string {
  const source = Function.prototype.toString.call(value);
  if (source.startsWith("class") && source.endsWith("}")) {
    let base = `[class ${value.name || "(anonymous)"}`;
    const parent = Object.getPrototypeOf(value) as { name?: string } | null;
    if (parent?.name) base += ` extends ${parent.name}`;
    return `${base}]`;
  }
  const kind = ctorName ?? "Function";
  let base = `[${kind === "AsyncFunction" || kind === "GeneratorFunction" || kind === "AsyncGeneratorFunction" ? kind : "Function"}`;
  base += value.name === "" ? " (anonymous)" : `: ${value.name}`;
  return `${base}]`;
}

// The first run of more than three frames an error's cause also has is cut to its first and last.
function stackFrames(err: Error, stack: string): string[] {
  const frames = stack.split("\n");
  const cause = (err as { cause?: unknown }).cause;
  if (!(cause instanceof Error) || !cause.stack) return frames;
  const causeStack = String(cause.stack);
  const causeAt = causeStack.indexOf("\n    at");
  if (causeAt === -1) return frames;
  const causeFrames = causeStack.slice(causeAt + 1).split("\n");
  for (let i = 0; i < frames.length - 3; i++) {
    const pos = causeFrames.indexOf(frames[i]);
    if (pos === -1 || causeFrames.length - pos <= 3) continue;
    let len = 1;
    const maxLen = Math.min(frames.length - i, causeFrames.length - pos);
    while (maxLen > len && frames[i + len] === causeFrames[pos + len]) len++;
    if (len > 3) {
      frames.splice(i + 1, len - 2, `    ... ${len - 2} lines matching cause stack trace ...`);
      break;
    }
  }
  return frames;
}

// An error prints as its stack, in brackets when it has no frames; its name, message and stack
// properties are dropped from the keys when the stack shows them, a cause or an AggregateError's
// errors are added (shown in brackets, not being enumerable).
function formatError(ctx: Context, err: Error, keys: PropertyKey[]): string {
  let stack = err.stack ? String(err.stack) : Error.prototype.toString.call(err);
  for (const name of ["name", "message", "stack"] as const) {
    const at = keys.indexOf(name);
    if (at !== -1 && stack.includes(String(err[name]))) keys.splice(at, 1);
  }
  if ("cause" in err && !keys.includes("cause")) keys.push("cause");
  if (Array.isArray((err as { errors?: unknown }).errors) && !keys.includes("errors"))
    keys.push("errors");
  let pos = (err.message && stack.indexOf(err.message)) || -1;
  if (pos !== -1) pos += err.message.length;
  const framesAt = stack.indexOf("\n    at", pos);
  if (framesAt === -1) stack = `[${stack}]`;
  else
    stack = `${stack.slice(0, framesAt)}\n${stackFrames(err, stack.slice(framesAt + 1)).join("\n")}`;
  if (ctx.indentationLvl !== 0)
    stack = stack.replaceAll("\n", `\n${" ".repeat(ctx.indentationLvl)}`);
  return stack;
}

function formatValue(ctx: Context, value: unknown, recurseTimes: number): string {
  if (typeof value !== "object" && typeof value !== "function") return formatPrimitive(ctx, value);
  if (value === null) return "null";
  if (ctx.seen.includes(value)) return "[Circular *1]";
  return formatRaw(ctx, value, recurseTimes);
}

function formatRaw(ctx: Context, value: object, recurseTimes: number): string {
  const ctorName = constructorName(value);
  let tag = (value as { [Symbol.toStringTag]?: unknown })[Symbol.toStringTag];
  if (
    typeof tag !== "string" ||
    (tag !== "" && Object.prototype.propertyIsEnumerable.call(value, Symbol.toStringTag))
  )
    tag = "";
  const t = tag as string;
  let base = "";
  let braces: [string, string] = ["{", "}"];
  let keys: PropertyKey[];
  let extrasType = OBJECT_TYPE;
  let formatter: (ctx: Context, recurseTimes: number) => string[] = () => [];

  if (Array.isArray(value)) {
    const prefix =
      ctorName !== "Array" || t !== "" ? getPrefix(ctorName, t, "Array", `(${value.length})`) : "";
    keys = Object.keys(value).filter((k) => !/^(0|[1-9][0-9]*)$/.test(k));
    braces = [`${prefix}[`, "]"];
    if (value.length === 0 && keys.length === 0) return `${braces[0]}]`;
    extrasType = ARRAY_EXTRAS_TYPE;
    formatter = (c, r) => formatArray(c, value, r);
  } else if (value instanceof Set) {
    const prefix = getPrefix(ctorName, t, "Set", `(${value.size})`);
    keys = keysOf(value);
    if (value.size === 0 && keys.length === 0) return `${prefix}{}`;
    braces = [`${prefix}{`, "}"];
    formatter = (c, r) => formatIterable(c, [...value], r, (v) => formatValue(c, v, r));
  } else if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const typed = value as unknown as ArrayLike<number | bigint>;
    const prefix = getPrefix(ctorName, t, "", `(${typed.length})`);
    keys = keysOf(value).filter((k) => typeof k !== "string" || !/^(0|[1-9][0-9]*)$/.test(k));
    braces = [`${prefix}[`, "]"];
    if (typed.length === 0 && keys.length === 0) return `${braces[0]}]`;
    extrasType = ARRAY_EXTRAS_TYPE;
    formatter = () => {
      const len = Math.min(MAX_ARRAY_LENGTH, typed.length);
      const out = Array.from({ length: len }, (_, i) => {
        const n = typed[i];
        return typeof n === "bigint" ? `${n}n` : formatNumber(n);
      });
      if (typed.length > len) out.push(remainingText(typed.length - len));
      return out;
    };
  } else if (value instanceof ArrayBuffer) {
    const bytes = new Uint8Array(value);
    keys = keysOf(value);
    braces = [`${getPrefix(ctorName, t, "ArrayBuffer")}{`, "}"];
    formatter = () => {
      let hex = [...bytes.subarray(0, MAX_ARRAY_LENGTH)]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join(" ");
      const remaining = bytes.length - MAX_ARRAY_LENGTH;
      if (remaining > 0) hex += ` ... ${remaining} more byte${remaining > 1 ? "s" : ""}`;
      return [`[Uint8Contents]: <${hex}>`, `[byteLength]: ${bytes.length}`];
    };
  } else if (value instanceof Map) {
    const prefix = getPrefix(ctorName, t, "Map", `(${value.size})`);
    keys = keysOf(value);
    if (value.size === 0 && keys.length === 0) return `${prefix}{}`;
    braces = [`${prefix}{`, "}"];
    formatter = (c, r) =>
      formatIterable(
        c,
        [...value],
        r,
        ([k, v]) => `${formatValue(c, k, r)} => ${formatValue(c, v, r)}`,
      );
  } else {
    keys = keysOf(value);
    if (ctorName === "Object") {
      if (t !== "") braces[0] = `${getPrefix(ctorName, t, "Object")}{`;
      if (keys.length === 0) return `${braces[0]}}`;
    } else if (typeof value === "function") {
      base = functionBase(value as (...args: unknown[]) => unknown, ctorName);
      if (keys.length === 0) return base;
    } else if (value instanceof RegExp) {
      base = RegExp.prototype.toString.call(value);
      if (keys.length === 0 || recurseTimes > DEPTH) return base;
    } else if (value instanceof Date) {
      base = Number.isNaN(value.getTime()) ? value.toString() : value.toISOString();
      if (keys.length === 0) return base;
    } else if (value instanceof Error) {
      base = formatError(ctx, value, keys);
      if (keys.length === 0) return base;
    } else {
      if (keys.length === 0) return `${ctxStyle(ctorName, t)}{}`;
      braces[0] = `${ctxStyle(ctorName, t)}{`;
    }
  }

  if (recurseTimes > DEPTH) {
    const name = ctxStyle(ctorName, t).slice(0, -1);
    return ctorName !== null ? `[${name}]` : name;
  }
  recurseTimes += 1;
  ctx.seen.push(value);
  ctx.currentDepth = recurseTimes;
  const output = formatter(ctx, recurseTimes);
  for (const key of keys) output.push(formatProperty(ctx, value, recurseTimes, key, extrasType));
  ctx.seen.pop();
  return reduceToSingleString(ctx, output, base, braces, extrasType, recurseTimes, value);
}

const remainingText = (remaining: number) =>
  `... ${remaining} more item${remaining > 1 ? "s" : ""}`;

function formatArray(ctx: Context, value: unknown[], recurseTimes: number): string[] {
  const len = Math.min(MAX_ARRAY_LENGTH, value.length);
  const output: string[] = [];
  for (let i = 0; i < len; i++)
    output.push(formatProperty(ctx, value, recurseTimes, i, ARRAY_TYPE));
  if (value.length > len) output.push(remainingText(value.length - len));
  return output;
}

function formatIterable<T>(
  ctx: Context,
  entries: T[],
  _recurseTimes: number,
  format: (entry: T) => string,
): string[] {
  const output: string[] = [];
  ctx.indentationLvl += 2;
  for (const entry of entries.slice(0, MAX_ARRAY_LENGTH)) output.push(format(entry));
  if (entries.length > MAX_ARRAY_LENGTH)
    output.push(remainingText(entries.length - MAX_ARRAY_LENGTH));
  ctx.indentationLvl -= 2;
  return output;
}

function formatProperty(
  ctx: Context,
  value: object,
  recurseTimes: number,
  key: PropertyKey,
  type: number,
): string {
  const desc = Object.getOwnPropertyDescriptor(value, key) ?? {
    value: (value as Record<PropertyKey, unknown>)[key],
    enumerable: true,
  };
  let str: string;
  if (desc.value !== undefined) {
    ctx.indentationLvl += 2;
    str = formatValue(ctx, desc.value, recurseTimes);
    ctx.indentationLvl -= 2;
  } else if (desc.get !== undefined) str = desc.set !== undefined ? "[Getter/Setter]" : "[Getter]";
  else if (desc.set !== undefined) str = "[Setter]";
  else str = "undefined";
  if (type === ARRAY_TYPE) return str;
  let name: string;
  // workerd's port of Node's inspect leaves a symbol key unbracketed (Node 20 and later bracket it).
  if (typeof key === "symbol") name = key.toString();
  else if (KEY.test(String(key))) name = key === "__proto__" ? "['__proto__']" : String(key);
  else name = strEscape(String(key));
  if (desc.enumerable === false) name = `[${name}]`;
  return `${name}: ${str}`;
}

function groupArrayElements(ctx: Context, output: string[], value: unknown[]): string[] {
  let totalLength = 0;
  let maxLength = 0;
  let outputLength = output.length;
  if (value.length > MAX_ARRAY_LENGTH) outputLength--; // "... n more items"
  const separatorSpace = 2;
  const dataLen: number[] = [];
  for (let i = 0; i < outputLength; i++) {
    const len = output[i].length;
    dataLen[i] = len;
    totalLength += len + separatorSpace;
    if (maxLength < len) maxLength = len;
  }
  const actualMax = maxLength + separatorSpace;
  if (
    actualMax * 3 + ctx.indentationLvl < BREAK_LENGTH &&
    (totalLength / actualMax > 5 || maxLength <= 6)
  ) {
    const averageBias = Math.sqrt(actualMax - totalLength / output.length);
    const biasedMax = Math.max(actualMax - 3 - averageBias, 1);
    const columns = Math.min(
      Math.round(Math.sqrt(2.5 * biasedMax * outputLength) / biasedMax),
      Math.floor((BREAK_LENGTH - ctx.indentationLvl) / actualMax),
      COMPACT * 4,
      15,
    );
    if (columns <= 1) return output;
    const tmp: string[] = [];
    const maxLineLength: number[] = [];
    for (let i = 0; i < columns; i++) {
      let lineMaxLength = 0;
      for (let j = i; j < output.length; j += columns)
        if (dataLen[j] > lineMaxLength) lineMaxLength = dataLen[j];
      maxLineLength.push(lineMaxLength + separatorSpace);
    }
    const numeric = value
      .slice(0, output.length)
      .every((v) => typeof v === "number" || typeof v === "bigint");
    for (let i = 0; i < outputLength; i += columns) {
      const max = Math.min(i + columns, outputLength);
      let str = "";
      let j = i;
      for (; j < max - 1; j++) {
        const cell = `${output[j]}, `;
        str += numeric
          ? cell.padStart(maxLineLength[j - i], " ")
          : cell.padEnd(maxLineLength[j - i], " ");
      }
      str += numeric ? output[j].padStart(maxLineLength[j - i] - separatorSpace, " ") : output[j];
      tmp.push(str);
    }
    if (value.length > MAX_ARRAY_LENGTH) tmp.push(output[outputLength]);
    return tmp;
  }
  return output;
}

function isBelowBreakLength(output: string[], start: number, base: string): boolean {
  let totalLength = output.length + start;
  if (totalLength + output.length > BREAK_LENGTH) return false;
  for (const entry of output) {
    totalLength += entry.length;
    if (totalLength > BREAK_LENGTH) return false;
  }
  return base === "" || !base.includes("\n");
}

function reduceToSingleString(
  ctx: Context,
  output: string[],
  base: string,
  braces: [string, string],
  extrasType: number,
  recurseTimes: number,
  value: unknown,
): string {
  const entries = output.length;
  if (extrasType === ARRAY_EXTRAS_TYPE && entries > 6)
    output = groupArrayElements(ctx, output, value as unknown[]);
  if (ctx.currentDepth - recurseTimes < COMPACT && entries === output.length) {
    const start = output.length + ctx.indentationLvl + braces[0].length + base.length + 10;
    if (isBelowBreakLength(output, start, base)) {
      const joined = output.join(", ");
      if (!joined.includes("\n"))
        return `${base ? `${base} ` : ""}${braces[0]} ${joined} ${braces[1]}`;
    }
  }
  const indentation = `\n${" ".repeat(ctx.indentationLvl)}`;
  return `${base ? `${base} ` : ""}${braces[0]}${indentation}  ${output.join(`,${indentation}  `)}${indentation}${braces[1]}`;
}

/** A value as workerd's (and Node's) `util.inspect` shows it with the default options. */
export function inspect(value: unknown): string {
  return formatValue({ indentationLvl: 0, currentDepth: 0, seen: [] }, value, 0);
}

/**
 * One `console.*` call's arguments as workerd writes them (Node's `util.format`): a first string
 * argument's `%s`, `%d`, `%i`, `%f`, `%j`, `%o`, `%O`, `%c` and `%%`, then every other argument
 * after a space, strings as they are and other values inspected.
 */
export function formatConsoleArgs(args: unknown[]): string {
  const first = args[0];
  let a = 0;
  let str = "";
  let join = "";
  if (typeof first === "string") {
    if (args.length === 1) return first;
    let lastPos = 0;
    for (let i = 0; i < first.length - 1; i++) {
      if (first.charCodeAt(i) !== 37) continue; // '%'
      const next = first.charCodeAt(++i);
      if (a + 1 !== args.length) {
        let temp: string;
        switch (next) {
          case 115: {
            // 's'
            const arg = args[++a];
            temp =
              typeof arg === "number"
                ? formatNumber(arg)
                : typeof arg === "bigint"
                  ? `${arg}n`
                  : typeof arg !== "object" || arg === null
                    ? String(arg)
                    : inspect(arg);
            break;
          }
          case 106: // 'j'
            try {
              temp = JSON.stringify(args[++a]) as string;
            } catch {
              temp = "[Circular]";
            }
            break;
          case 100: // 'd'
          case 105: // 'i'
          case 102: {
            // 'f'
            const arg = args[++a];
            temp =
              typeof arg === "bigint"
                ? `${arg}n`
                : typeof arg === "symbol"
                  ? "NaN"
                  : formatNumber(
                      next === 100
                        ? Number(arg)
                        : next === 105
                          ? // biome-ignore lint/correctness/useParseIntRadix: %i reads "0x10" as 16, as workerd does.
                            Number.parseInt(arg as string)
                          : Number.parseFloat(arg as string),
                    );
            break;
          }
          case 79: // 'O'
          case 111: // 'o'
            temp = inspect(args[++a]);
            break;
          case 99: // 'c'
            a += 1;
            temp = "";
            break;
          case 37: // '%'
            str += first.slice(lastPos, i);
            lastPos = i + 1;
            continue;
          default:
            continue;
        }
        if (lastPos !== i - 1) str += first.slice(lastPos, i - 1);
        str += temp;
        lastPos = i + 1;
      } else if (next === 37) {
        str += first.slice(lastPos, i);
        lastPos = i + 1;
      }
    }
    if (lastPos !== 0) {
      a++;
      join = " ";
      if (lastPos < first.length) str += first.slice(lastPos);
    }
  }
  while (a < args.length) {
    const value = args[a];
    str += join + (typeof value !== "string" ? inspect(value) : value);
    join = " ";
    a++;
  }
  return str;
}
