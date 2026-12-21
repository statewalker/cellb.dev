/**
 * Headers and status texts as workerd carries them between a binding and the service it calls.
 * There a value is bytes (kj::HttpHeaders): the UTF-8 of the text the C++ binding or the service's
 * JS set, and workerd's Headers and Response give JS that text back (api/headers.c++ keeps
 * kj::Strings; http.c++'s validateStatusText, without `pedantic_wpt`, refuses only control
 * characters). So a KV value's metadata, or a status text the KV service builds from a request,
 * may hold any character. A host's Headers and Response follow the Fetch standard instead: a value
 * is a byte string, one character per byte, and a character above U+00FF is refused.
 *
 * So the bytes travel here as such byte strings: a binding's port writes and reads them as
 * workerd's C++ binding does (`utf8Bytes`, `utf8Text`), and the service's JS sees them as
 * workerd's JS would, through `serviceRequest` and `ServiceResponse`.
 */

const encoder = new TextEncoder();
// As jsg makes a string of bytes (v8's NewFromUtf8): invalid sequences replaced, a BOM kept.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** Whether `s` is all ASCII: its UTF-8, as a byte string, is then `s` itself. */
function ascii(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return false;
  return true;
}

/** The UTF-8 of `text` as a byte string, one character per byte: how a host's Headers hold it. */
export function utf8Bytes(text: string): string {
  if (ascii(text)) return text;
  const bytes = encoder.encode(text);
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x2000)
    out += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
  return out;
}

/** The text whose UTF-8 a byte string holds: what workerd gives JS for a header's bytes. */
export function utf8Text(bytes: string): string {
  if (ascii(bytes)) return bytes;
  const b = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) b[i] = bytes.charCodeAt(i);
  return decoder.decode(b);
}

/** workerd's Headers over a host's that holds their bytes: values read and written as text. */
class WorkerdHeaders {
  readonly #bytes: Headers;

  constructor(bytes: Headers) {
    this.#bytes = bytes;
  }

  get(name: string): string | null {
    const value = this.#bytes.get(name);
    return value === null ? null : utf8Text(value);
  }

  has(name: string): boolean {
    return this.#bytes.has(name);
  }

  set(name: string, value: string): void {
    this.#bytes.set(name, utf8Bytes(String(value)));
  }

  append(name: string, value: string): void {
    this.#bytes.append(name, utf8Bytes(String(value)));
  }

  delete(name: string): void {
    this.#bytes.delete(name);
  }

  getSetCookie(): string[] {
    return this.#bytes.getSetCookie().map(utf8Text);
  }

  forEach(fn: (value: string, name: string, headers: this) => void, thisArg?: unknown): void {
    for (const [name, value] of this.entries()) fn.call(thisArg, value, name, this);
  }

  *entries(): IterableIterator<[string, string]> {
    for (const [name, value] of this.#bytes) yield [name, utf8Text(value)];
  }

  keys(): IterableIterator<string> {
    return this.#bytes.keys();
  }

  *values(): IterableIterator<string> {
    for (const [, value] of this.entries()) yield value;
  }

  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.entries();
  }
}

/** The request a binding sent, as workerd hands it to the service's JS: with workerd's Headers. */
export function serviceRequest(request: Request): Request {
  return Object.defineProperty(request, "headers", { value: new WorkerdHeaders(request.headers) });
}

/** A host's Headers holding the UTF-8 of what `init` sets, as workerd's Headers would carry it. */
function headerBytes(init: HeadersInit): Headers {
  const bytes = new Headers();
  const view = new WorkerdHeaders(bytes);
  const pairs =
    Symbol.iterator in Object(init)
      ? (init as Iterable<[string, string]>)
      : Object.entries(init as Record<string, string>);
  for (const [name, value] of pairs) view.append(name, value);
  return bytes;
}

/**
 * workerd's Response, as a service's JS constructs it: its headers and status text carried as
 * their UTF-8, the status text refused only for a control character other than a tab.
 */
export class ServiceResponse extends Response {
  readonly #statusText: string | undefined;

  constructor(body?: BodyInit | null, init?: ResponseInit) {
    let statusText: string | undefined;
    if (init?.statusText !== undefined) {
      statusText = String(init.statusText);
      for (let i = 0; i < statusText.length; i++) {
        const c = statusText.charCodeAt(i);
        if (c < 0x20 && c !== 0x09) throw new TypeError("Invalid statusText");
      }
    }
    super(
      body,
      init && {
        ...init,
        statusText: undefined,
        headers: init.headers === undefined ? undefined : headerBytes(init.headers),
      },
    );
    this.#statusText = statusText === undefined ? undefined : utf8Bytes(statusText);
  }

  override get statusText(): string {
    return this.#statusText ?? super.statusText;
  }
}
