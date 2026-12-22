/**
 * Fetch's header values and status texts as workerd keeps them (statewalker/cellb.dev#530).
 *
 * On workerd a header value is bytes (kj::HttpHeaders): the UTF-8 of the text JavaScript set,
 * which its Headers gives back as that text (api/headers.c++ keeps kj::Strings), and a status text
 * may hold any text but a control character (http.c++'s validateStatusText, without
 * `pedantic_wpt`). So Worker code sets and reads `"€ 東京"` in a header, and the client receives
 * its UTF-8. A host's Headers and Response follow the Fetch standard instead: a value is a byte
 * string, one character per byte, and a character above U+00FF is refused.
 *
 * So CellB keeps the bytes where the host keeps them: every host Headers, Request and Response
 * holds the UTF-8 of the text, one character per byte, whoever made it, and what reaches a socket
 * is those bytes. Worker code sees them through workerd's classes (`WorkersHeaders` here;
 * `WorkersRequest` and `WorkersResponse` beside the classes they extend), which encode the text
 * it gives and decode the bytes it reads. A host object becomes one of them by its prototype
 * alone (`presentHeaders`), without a copy: an incoming request, a `fetch()` result. ASCII, the
 * bytes of itself, is never copied either way.
 */

/** The host's own Headers, as this module sees it (it is external to user bundles). */
const HostHeaders = globalThis.Headers;
const host = HostHeaders.prototype;

const encoder = new TextEncoder();
// As jsg makes a string of bytes (v8's NewFromUtf8): invalid sequences replaced, a BOM kept.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

const NON_ASCII = /[\x80-\uffff]/;
/** Whether `s` holds a character above U+007F: its UTF-8 is then not `s` itself. */
export const nonAscii = (s: string): boolean => NON_ASCII.test(s);

/** One character per byte, in chunks (a long value would overflow the argument list). */
function byteString(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x2000)
    out += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
  return out;
}

/**
 * v8's WriteUtf8 without replacement, as jsg converts a string: a lone surrogate becomes its own
 * three bytes (ED A0 80 for U+D800), which read back as three replacements.
 */
function generalizedUtf8(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    let c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
        i++;
      }
    }
    if (c < 0x80) out += String.fromCharCode(c);
    else if (c < 0x800) out += String.fromCharCode(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c < 0x10000)
      out += String.fromCharCode(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    else
      out += String.fromCharCode(
        0xf0 | (c >> 18),
        0x80 | ((c >> 12) & 0x3f),
        0x80 | ((c >> 6) & 0x3f),
        0x80 | (c & 0x3f),
      );
  }
  return out;
}

const isWellFormed = (s: string): boolean =>
  (s as { isWellFormed?(): boolean }).isWellFormed?.() ??
  !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);

/**
 * The bytes workerd's Body holds for `text` (jsg's `kj::String`: V8's UTF-8 without replacement),
 * where they differ from the host's: a text with a lone surrogate, which workerd writes as its own
 * three bytes (WTF-8: ED A0 80 for U+D800) and the host as U+FFFD. `undefined` for a well-formed
 * text, whose UTF-8 is the host's too.
 */
export function wtf8Bytes(text: string): Uint8Array | undefined {
  if (isWellFormed(text)) return undefined;
  const bytes = generalizedUtf8(text);
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = bytes.charCodeAt(i);
  return out;
}

/** The UTF-8 of `text` as a byte string, one character per byte: how a host's Headers hold it. */
export function utf8Bytes(text: string): string {
  if (!NON_ASCII.test(text)) return text;
  return isWellFormed(text) ? byteString(encoder.encode(text)) : generalizedUtf8(text);
}

/**
 * The text whose UTF-8 a byte string holds: what workerd gives JS for a header's bytes. A string
 * with a character above U+00FF holds no bytes (undici reads a status line's reason as UTF-8
 * already): it is its own text.
 */
export function utf8Text(bytes: string): string {
  if (!NON_ASCII.test(bytes)) return bytes;
  const b = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes.charCodeAt(i);
    if (c > 0xff) return bytes;
    b[i] = c;
  }
  return decoder.decode(b);
}

// RFC 7230's tchar: workerd's isHttpTokenChar for ASCII (header-validation.h). workerd takes the
// bytes above 0x7F as well, which no host's Headers can hold: such a name is refused here.
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// HTTP whitespace (isHttpWhitespace), trimmed from both ends of a value as workerd's
// normalizeHeaderValue trims it; then NUL, CR and LF are refused (isValidHeaderValue).
const EDGES = /^[\t\n\r ]+|[\t\n\r ]+$/g;
const FORBIDDEN = /[\0\r\n]/;
const isHttpWhitespace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;

/** A header name as workerd checks it: `TypeError: Invalid header name.` */
export function headerName(name: unknown): string {
  const n = `${name}`;
  if (!TOKEN.test(n)) throw new TypeError("Invalid header name.");
  return n;
}

/**
 * A header value as workerd normalizes it (`TypeError: Invalid header value.`), as the bytes a
 * host's Headers holds.
 */
export function headerValue(value: unknown): string {
  let v = `${value}`;
  if (
    v.length &&
    (isHttpWhitespace(v.charCodeAt(0)) || isHttpWhitespace(v.charCodeAt(v.length - 1)))
  )
    v = v.replace(EDGES, "");
  if (FORBIDDEN.test(v)) throw new TypeError("Invalid header value.");
  return utf8Bytes(v);
}

/**
 * A status text as workerd checks it (`TypeError: Invalid statusText`): any text but a control
 * character other than a tab; under `pedantic_wpt`, the Fetch standard's reason phrase (a byte
 * string of tabs, spaces, visible ASCII and obs-text).
 */
export function checkStatusText(text: string, pedantic = false): string {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 ? c !== 0x09 : pedantic && (c > 0xff || c === 0x7f))
      throw new TypeError("Invalid statusText");
  }
  return text;
}

/** The bytes of a status text that a host's Response can hold (no DEL, which workerd allows). */
export const hostReasonBytes = (bytes: string): string =>
  bytes.includes("\x7f") ? bytes.replaceAll("\x7f", "") : bytes;

/** Whether `proto` is on `v`'s prototype chain (`instanceof` without `Symbol.hasInstance`). */
export const inherits = (v: object, proto: object): boolean =>
  Object.prototype.isPrototypeOf.call(proto, v);

/** Whether `h` presents text to Worker code (workerd's Headers), rather than the host's bytes. */
export const presentsText = (h: object): boolean => inherits(h, WorkersHeaders.prototype);

/** The bytes a host Headers holds (whatever presents them), as name-value pairs. */
export function byteEntries(h: Headers): [string, string][] {
  return Array.from(host.entries.call(h));
}

/** The bytes of header `name` that a host Headers holds (whatever presents them). */
export const hostGet = (h: Headers, name: string): string | null => host.get.call(h, name);

/** Whether a host Headers holds a value whose bytes are not ASCII. */
export function holdsNonAscii(h: Headers): boolean {
  for (const [, v] of host.entries.call(h)) if (NON_ASCII.test(v)) return true;
  return false;
}

/**
 * The pairs of a HeadersInit that Worker code wrote as text, as bytes: workerd's Headers
 * constructor (a sequence of pairs, or a record), each value normalized before its name is
 * checked, as its append does. Another Headers gives the bytes it holds.
 */
export function textInitBytes(init: HeadersInit): HeadersInit {
  if (init instanceof HostHeaders) return presentsText(init) ? byteEntries(init) : init;
  // Not an object: the host's own refusal.
  if (init === null || typeof init !== "object") return init;
  const out: [string, string][] = [];
  const iterator = (init as { [Symbol.iterator]?: unknown })[Symbol.iterator];
  if (iterator !== undefined && iterator !== null) {
    if (typeof iterator !== "function") return init;
    for (const item of init as Iterable<Iterable<unknown>>) {
      const pair = Array.from(item);
      if (pair.length !== 2)
        throw new TypeError(
          "To initialize a Headers object from a sequence, each inner sequence must have exactly two elements.",
        );
      const value = headerValue(pair[1]);
      out.push([headerName(pair[0]), value]);
    }
    return out;
  }
  for (const name of Object.keys(init)) {
    const value = headerValue((init as Record<string, unknown>)[name]);
    out.push([headerName(name), value]);
  }
  return out;
}

/**
 * A host Headers (host prototype) holding the bytes of `init`, which Worker code wrote as text; a
 * host Headers (holding bytes already) is returned as it is.
 */
export function hostHeadersOf(init: HeadersInit): Headers {
  const bytes = textInitBytes(init);
  return bytes instanceof HostHeaders ? bytes : new HostHeaders(bytes);
}

/** A host's Headers (host prototype) with the bytes another one holds. */
export function copyHostHeaders(h: Headers): Headers {
  return new HostHeaders(presentsText(h) ? byteEntries(h) : h);
}

/** `h` presenting its bytes as text to Worker code, as workerd's Headers: its prototype changed. */
export function presentHeaders<H extends Headers>(h: H): H {
  if (!inherits(h, WorkersHeaders.prototype)) Object.setPrototypeOf(h, WorkersHeaders.prototype);
  return h;
}

/**
 * Headers that Worker code cannot change, as workerd's `IMMUTABLE` guard (api/headers.c++): an
 * incoming request's, a response received across a Worker boundary or from `fetch()`,
 * `Response.redirect()`'s, and their clones. CellB's own code changes them through the host's
 * methods (or copies), which this guard does not check.
 */
const immutable = new WeakSet<Headers>();

/** `h` made immutable to Worker code (workerd's `Headers::Guard::IMMUTABLE`). */
export function immutableHeaders<H extends Headers>(h: H): H {
  immutable.add(h);
  return h;
}

/** Whether Worker code cannot change `h`. */
export const isImmutableHeaders = (h: Headers): boolean => immutable.has(h);

/**
 * workerd's `checkGuard()`: an immutable Headers refuses a change before its name or value is
 * looked at.
 */
function checkGuard(h: Headers): void {
  if (immutable.has(h)) throw new TypeError("Can't modify immutable headers.");
}

/** The host refused a change after the name and value passed: its headers are immutable. */
function guarded<T>(change: () => T): T {
  try {
    return change();
  } catch (e) {
    if (e instanceof TypeError) throw new TypeError("Can't modify immutable headers.");
    throw e;
  }
}

/** An iterator of the host's, each item mapped. */
function* mapped<T, U>(items: Iterable<T>, f: (item: T) => U): Generator<U, undefined, unknown> {
  for (const item of items) yield f(item);
}

const textPair = (pair: [string, string]): [string, string] => {
  pair[1] = utf8Text(pair[1]);
  return pair;
};

/**
 * workerd's `Headers`, Worker code's global: a host Headers whose values are the UTF-8 of the
 * text set (one character per byte, as the host holds them) and are read back as that text.
 * Names are checked, and values normalized, with workerd's messages; `getAll("Set-Cookie")` is
 * workerd's legacy extension. Any host Headers is an instance (`instanceof Headers`).
 */
export class WorkersHeaders extends HostHeaders {
  constructor(init?: HeadersInit) {
    super(init === undefined ? undefined : textInitBytes(init));
  }

  override get(name: string): string | null {
    const value = host.get.call(this, headerName(name));
    return value === null ? null : utf8Text(value);
  }

  /** workerd's legacy `getAll()`: Set-Cookie's values, for that name alone. */
  getAll(name: string): string[] {
    if (`${name}`.toLowerCase() !== "set-cookie")
      throw new TypeError('getAll() can only be used with the header name "Set-Cookie".');
    return this.getSetCookie();
  }

  override getSetCookie(): string[] {
    return host.getSetCookie.call(this).map(utf8Text);
  }

  override has(name: string): boolean {
    return host.has.call(this, headerName(name));
  }

  override set(name: string, value: string): void {
    checkGuard(this);
    const bytes = headerValue(value);
    const n = headerName(name);
    guarded(() => host.set.call(this, n, bytes));
  }

  override append(name: string, value: string): void {
    checkGuard(this);
    const bytes = headerValue(value);
    const n = headerName(name);
    guarded(() => host.append.call(this, n, bytes));
  }

  override delete(name: string): void {
    checkGuard(this);
    const n = headerName(name);
    guarded(() => host.delete.call(this, n));
  }

  override forEach(
    callback: (value: string, name: string, parent: Headers) => void,
    thisArg?: unknown,
  ): void {
    // Not a function: the host's refusal.
    if (typeof callback !== "function") host.forEach.call(this, callback, thisArg);
    else for (const [name, value] of this.entries()) callback.call(thisArg, value, name, this);
  }

  override entries(): HeadersIterator<[string, string]> {
    return mapped(host.entries.call(this), textPair) as HeadersIterator<[string, string]>;
  }

  override keys(): HeadersIterator<string> {
    return host.keys.call(this);
  }

  override values(): HeadersIterator<string> {
    return mapped(host.values.call(this), utf8Text) as HeadersIterator<string>;
  }

  override [Symbol.iterator](): HeadersIterator<[string, string]> {
    return this.entries();
  }

  /** Every host Headers is one: an incoming request's, a `fetch()` result's. */
  static [Symbol.hasInstance](v: unknown): boolean {
    return v instanceof HostHeaders;
  }
}
