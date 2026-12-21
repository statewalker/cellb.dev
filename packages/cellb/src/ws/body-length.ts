/**
 * The length of a body, where it is known without reading it, as workerd knows one
 * (`ReadableStream::tryGetLength`): a body made of bytes, text, a Blob or URLSearchParams, a
 * FixedLengthStream's, an answer received with a Content-Length, and a copy of any of them (a
 * clone, a response made over the same stream, one carried to another realm). workerd's server
 * frames such a body with `Content-Length` and any other chunked (statewalker/cellb.dev#536);
 * a fleet node's listener asks here (peer/workerd-http.ts).
 *
 * The lengths are kept by stream, in one registry per realm (a global symbol's), whichever copy
 * of this module notes them. So are the bodies workerd's server writes once the handler is done
 * (`proxiedBody`).
 */

/** A text body: its UTF-8 is measured when asked. */
type Noted = number | string;

const REGISTRY = Symbol.for("cellb.bodyLengths");
const CLOSING = Symbol.for("cellb.closesConnection");
const PROXIED = Symbol.for("cellb.proxiedBodies");

const realm = globalThis as {
  [REGISTRY]?: WeakMap<ReadableStream, Noted>;
  [CLOSING]?: WeakSet<Response>;
  [PROXIED]?: WeakSet<ReadableStream>;
};
if (!realm[REGISTRY]) realm[REGISTRY] = new WeakMap();
if (!realm[CLOSING]) realm[CLOSING] = new WeakSet();
if (!realm[PROXIED]) realm[PROXIED] = new WeakSet();
const lengths = realm[REGISTRY];
const closing = realm[CLOSING];
const proxied = realm[PROXIED];

/**
 * The length of a body in memory that is known once it is read whole (a FormData's multipart
 * text): the server reads it, then sends it with its length.
 */
export const WHOLE = -1;

/** Notes that `stream` holds `length` bytes (or WHOLE). */
export function noteBodyLength(stream: ReadableStream | null | undefined, length: number): void {
  if (stream && (length === WHOLE || (Number.isSafeInteger(length) && length >= 0)))
    lengths.set(stream, length);
}

/**
 * Notes the length of `body`, the stream of a body made from `init` (a Response's, a Request's),
 * and that a body made of bytes, text or a Blob is one workerd's server writes once the handler
 * is done (`proxiedBody`).
 */
export function noteInitLength(body: ReadableStream | null, init: unknown): void {
  if (!body || init === null || init === undefined) return;
  if (!(init instanceof ReadableStream)) proxied.add(body);
  if (typeof init === "string") lengths.set(body, init);
  // a number or a boolean: its text, as the constructor takes it
  else if (typeof init !== "object" && typeof init !== "function") lengths.set(body, String(init));
  else if (init instanceof ArrayBuffer || ArrayBuffer.isView(init))
    lengths.set(body, init.byteLength);
  else if (typeof Blob !== "undefined" && init instanceof Blob) lengths.set(body, init.size);
  else if (typeof URLSearchParams !== "undefined" && init instanceof URLSearchParams)
    // ASCII: the serializer percent-encodes the rest
    lengths.set(body, init.toString().length);
  else if (typeof FormData !== "undefined" && init instanceof FormData) lengths.set(body, WHOLE);
  // a ReadableStream: its own, if noted (`new Response(other.body, other)`)
}

/** `from`'s length, noted for `to` too (a stream that hands `from`'s bytes on), and its kind. */
export function carryBodyLength(
  from: ReadableStream | null | undefined,
  to: ReadableStream | null | undefined,
): void {
  if (!from || !to) return;
  const noted = lengths.get(from);
  if (noted !== undefined) lengths.set(to, noted);
  if (proxied.has(from)) proxied.add(to);
}

/**
 * Notes that `stream` came from elsewhere (a subrequest's answer, a Durable Object's or a
 * service's): workerd's server writes such a body once the handler is done (`proxiedBody`).
 */
export function noteProxiedBody(stream: ReadableStream | null | undefined): void {
  if (stream) proxied.add(stream);
}

/**
 * Whether workerd's server writes `body` once the request's handler is done (kj's deferred
 * proxying): none, bytes or text Worker code gave, or a body that came from elsewhere. One that
 * Worker code streams itself (a ReadableStream, a TransformStream's or FixedLengthStream's
 * readable it writes) is written while the request runs, so the request is still running while
 * it goes (its `signal` aborts if the client goes away then).
 */
export const proxiedBody = (body: ReadableStream | null): boolean =>
  body === null || proxied.has(body);

/**
 * The length of `body` in bytes, if known without reading it: 0 for no body, WHOLE for one known
 * once read, undefined if unknown.
 */
export function bodyLength(body: ReadableStream | null): number | undefined {
  if (body === null) return 0;
  const noted = lengths.get(body);
  if (typeof noted !== "string") return noted;
  const n = utf8Length(noted);
  lengths.set(body, n);
  return n;
}

/** The byte length of `text`'s UTF-8 (a lone surrogate as U+FFFD, as TextEncoder writes it). */
function utf8Length(text: string): number {
  let n = text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) continue;
    if (c < 0x800) n += 1;
    else {
      const d = text.charCodeAt(i + 1);
      // a surrogate pair: 4 bytes for its 2 units
      if (c >= 0xd800 && c < 0xdc00 && d >= 0xdc00 && d < 0xe000) i++;
      n += 2;
    }
  }
  return n;
}

/**
 * Marks `res` as the answer to an exception (workerd's bare 500): the server says
 * `Connection: close` first and ends the connection after it, whatever the client asked.
 */
export function closingAnswer<R extends Response>(res: R): R {
  closing.add(res);
  return res;
}

/** Whether `res` closes its connection (`closingAnswer`). */
export const closesConnection = (res: Response): boolean => closing.has(res);
