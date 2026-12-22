/**
 * The Cache API's backend as `workerd serve` runs it: workerd's `cache` service
 * (`CacheDirectory`, server/services/cache.rs), on the protocol workerd's `caches` speak to it
 * (api/cache.c++), its entries kept as workerd keeps them, so a state directory holds the same
 * files whichever of the two wrote them.
 *
 * - A match is `get`: a fresh entry, else none. One or several byte ranges (`Range`), and
 *   `If-None-Match` or `If-Modified-Since` with a 304, as Miniflare answers them.
 * - A put is `put`: its payload is the response serialized as HTTP/1.1 (head, then the body as
 *   the response sends it, still content-encoded). 204 stored, 413 not, 400 a head that does not
 *   parse; whether a response is stored, and for how long, follows Miniflare (`lifetime`).
 * - A delete is `purge`: whether a fresh entry was there.
 *
 * Entries live in the files' `root` (`<state>/cache` on Node, where `workerd serve` keeps them):
 * `<cache>/<key>`, each the SHA-256 of the name in lowercase hex, `default` for the default cache
 * (`entryName`). A file is a record: a line with its expiry in ms since the epoch, then the
 * response as HTTP/1.1, its body as it was put. A put writes a draft beside the entry and moves it
 * into place once the whole body was read, so an entry is never partial. An expired or corrupt
 * entry is a miss, and is removed when read.
 *
 * Several runtimes may use one directory at once (a browser's shards and tabs: `lock`), as a
 * multithreaded workerd's threads use its one cache service: each call on an entry takes the
 * entry's lock, shared to read it, exclusive to move a put into place or remove it, and a match
 * reads its head and body from one version of the entry's file (`open`), as workerd reads a
 * record through one file descriptor.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { FilesApi } from "@statewalker/webrun-files";

/** The largest body stored, as production's default `cache_max_file_size`. */
export const MAX_ENTRY = 512 * 1024 * 1024;
/** The largest response head read, and the largest record head written. */
export const MAX_HEAD = 1024 * 1024;
/** How much of a record a match reads for its head: 4 KiB at a time, until past MAX_HEAD. */
const LOAD_BOUND = MAX_HEAD + 4096;
/** The statuses http-cache-semantics stores, and those it stores without an explicit lifetime. */
const KNOWN = new Set([200, 203, 204, 206, 300, 301, 302, 303, 307, 308, 404, 405, 410, 414, 501]);
const BY_DEFAULT = new Set([200, 203, 204, 300, 301, 404, 405, 410, 414, 501]);
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
const DAY_MS = 24n * 3600n * 1000n;
const U64_MAX = (1n << 64n) - 1n;

const encoder = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lossy = new TextDecoder("utf-8", { ignoreBOM: true });

// =======================================================================================
// Headers, as the `http` crate's HeaderMap holds them

/**
 * A response's headers: lowercase names, values as bytes (one character per byte), in order. A
 * name may repeat; `get` gives its first value, as HeaderMap does.
 */
export class HeaderList {
  readonly entries: [string, string][];
  constructor(entries: Iterable<[string, string]> = []) {
    this.entries = [...entries];
  }
  get(name: string): string | undefined {
    return this.entries.find(([n]) => n === name)?.[1];
  }
  has(name: string): boolean {
    return this.entries.some(([n]) => n === name);
  }
  append(name: string, value: string): void {
    this.entries.push([name, value]);
  }
  remove(name: string): void {
    for (let i = this.entries.length - 1; i >= 0; i--)
      if (this.entries[i]?.[0] === name) this.entries.splice(i, 1);
  }
  /** Its only value: in the place of the first, else last. */
  insert(name: string, value: string): void {
    const at = this.entries.findIndex(([n]) => n === name);
    if (at < 0) {
      this.entries.push([name, value]);
      return;
    }
    this.remove(name);
    this.entries.splice(at, 0, [name, value]);
  }
}

// RFC 7230's tchar, as HeaderName::from_bytes takes a name (uppercase letters made lowercase).
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// The bytes HeaderValue::from_bytes takes: no control character but a tab, no DEL.
const VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;
// Visible ASCII, as HeaderValue::to_str reads a value.
const VISIBLE = /^[\t\x20-\x7e]*$/;

/** One character per byte. */
export function byteString(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x2000)
    out += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
  return out;
}

/** The bytes of a byte string (one character per byte). */
export function stringBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** The first value of `name`, unless it is empty or not visible ASCII (`text_of`). */
function textOf(headers: HeaderList, name: string): string | undefined {
  const value = headers.get(name);
  return value !== undefined && value !== "" && VISIBLE.test(value) ? value : undefined;
}

// Rust's `char::is_whitespace` (Unicode White_Space), as `str::trim` trims.
const WS = "\\t-\\r \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const TRIM = new RegExp(`^[${WS}]+|[${WS}]+$`, "g");
const TRIM_START = new RegExp(`^[${WS}]+`);
const rustTrim = (s: string) => s.replace(TRIM, "");
const rustTrimStart = (s: string) => s.replace(TRIM_START, "");
/** Whether `s` is ASCII. */
const isAscii = (s: string) => {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return false;
  return true;
};
/** `to_ascii_lowercase`: only ASCII letters made lowercase. */
const asciiLower = (s: string) => s.replace(/[A-Z]+/g, (c) => c.toLowerCase());
/** `trim_ascii` of a byte string. */
const trimAscii = (s: string) => s.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "");

// =======================================================================================
// Pure parts

/**
 * The path of the entry for `key` (a request's URL, or its `cf.cacheKey`, as UTF-8) in the cache
 * named `namespace` (its name's UTF-8; empty for `caches.default`): `<cache>/<key>`, each the
 * SHA-256 in lowercase hex, but `default` for the default cache.
 */
export function entryName(namespace: Uint8Array, key: Uint8Array): string {
  const cache = namespace.length === 0 ? "default" : bytesToHex(sha256(namespace));
  return `${cache}/${bytesToHex(sha256(key))}`;
}

/** Where the blank line that ends a head starts in `buf`, whose first `from` bytes were searched. */
function blankLine(buf: Uint8Array, length: number, from: number): number | undefined {
  for (let i = Math.max(0, from - 3); i + 3 < length; i++)
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i;
  return undefined;
}

/** A response head as an entry keeps it: its status, its text and its headers. */
export interface ResponseHead {
  status: number;
  text: string;
  headers: HeaderList;
}

/** Rust's `str::parse::<u64>`: an optional `+`, then digits; none past u64's range. */
function parseU64(s: string): bigint | undefined {
  if (!/^\+?[0-9]+$/.test(s)) return undefined;
  const n = BigInt(s);
  return n > U64_MAX ? undefined : n;
}

/** A response head without its blank line: the status, its text and the headers (`parse_head`). */
export function parseHead(head: Uint8Array): ResponseHead | undefined {
  const lines: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i <= head.length; i++)
    if (i === head.length || head[i] === 10) {
      let end = i;
      if (end > start && head[end - 1] === 13) end--;
      lines.push(head.subarray(start, end));
      start = i + 1;
    }
  let line: string;
  try {
    line = utf8.decode(lines[0]);
  } catch {
    return undefined;
  }
  if (!line.startsWith("HTTP/")) return undefined;
  const afterVersion = line.indexOf(" ", 5);
  if (afterVersion < 0) return undefined;
  const rest = line.slice(afterVersion + 1);
  const space = rest.indexOf(" ");
  const code = space < 0 ? rest : rest.slice(0, space);
  const text = space < 0 ? "" : rest.slice(space + 1);
  const status = parseU64(code);
  if (status === undefined || status < 100n || status >= 1000n) return undefined;
  const headers = new HeaderList();
  for (const bytes of lines.slice(1)) {
    const colon = bytes.indexOf(58);
    if (colon < 0) return undefined;
    const name = byteString(bytes.subarray(0, colon));
    const value = trimAscii(byteString(bytes.subarray(colon + 1)));
    if (!VALUE.test(value) || !TOKEN.test(name) || name.length > 0xffff) return undefined;
    headers.append(name.toLowerCase(), value);
  }
  return { status: Number(status), text, headers };
}

/** An entry's file up to its body: the expiry line, the head and the blank line. */
export function recordHead(expires: bigint, head: ResponseHead): Uint8Array {
  let out = `${expires}\r\nHTTP/1.1 ${head.status} ${byteString(encoder.encode(head.text))}\r\n`;
  for (const [name, value] of head.headers.entries) out += `${name}: ${value}\r\n`;
  return stringBytes(`${out}\r\n`);
}

/** Whether the record whose first bytes are `start` (24 do) is fresh at `now` (workerd's `fresh`). */
export function recordFresh(start: Uint8Array, now: bigint): boolean {
  const e = expiry(start.subarray(0, 24));
  return e !== undefined && e > now;
}

/** A record's expiry, from its first line. */
function expiry(record: Uint8Array): bigint | undefined {
  const newline = record.indexOf(10);
  try {
    return parseU64(
      utf8.decode(newline < 0 ? record : record.subarray(0, newline)).replace(TRIM_END, ""),
    );
  } catch {
    return undefined;
  }
}
const TRIM_END = new RegExp(`[${WS}]+$`);

/** The response an entry's head (without its blank line) stores, if it is fresh at `now`. */
export function parseRecord(head: Uint8Array, now: bigint): ResponseHead | undefined {
  const newline = head.indexOf(10);
  if (newline < 0) return undefined;
  const expires = expiry(head);
  if (expires === undefined || expires <= now) return undefined;
  return parseHead(head.subarray(newline + 1));
}

/**
 * A `Range` header's inclusive ranges of a body of `size` bytes, as Miniflare's `shared/range.ts`
 * parses it: none for the whole body, `undefined` if it is unsatisfiable.
 */
export function parseRanges(header: string, size: number): [number, number][] | undefined {
  const eq = header.indexOf("=");
  if (eq < 0) return undefined;
  const unit = header.slice(0, eq).replace(/^ +| +$/g, "");
  const spec = header.slice(eq + 1);
  if (asciiLower(unit) !== "bytes") return undefined;
  const bound = (s: string): bigint | null | undefined => {
    const t = s.replace(/^ +| +$/g, "");
    if (t === "") return null;
    if (!/^[0-9]+$/.test(t)) return undefined;
    const n = BigInt(t);
    return n > U64_MAX ? undefined : n;
  };
  const out: [number, number][] = [];
  if (rustTrimStart(spec) === "") return out;
  const total = BigInt(size);
  for (const part of spec.split(",")) {
    const dash = part.indexOf("-");
    if (dash < 0) return undefined;
    const first = bound(part.slice(0, dash));
    const last = bound(part.slice(dash + 1));
    if (first === undefined || last === undefined) return undefined;
    if (first !== null) {
      if (first >= total || (last !== null && first > last)) return undefined;
      const end = last === null || last > total - 1n ? total - 1n : last;
      out.push([Number(first), Number(end)]);
    } else if (last === null) return undefined;
    else if (last >= total) return [];
    else if (last !== 0n) out.push([size - Number(last), size - 1]);
  }
  return out;
}

/** The opaque part of an entity tag, weak or strong. */
function entityTag(value: string): string | undefined {
  let v = rustTrim(value);
  if (v.startsWith("W/")) v = v.slice(2);
  if (!v.startsWith('"')) return undefined;
  v = v.slice(1);
  if (!v.endsWith('"')) return undefined;
  v = v.slice(0, -1);
  return v === "" ? undefined : v;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

interface HttpDate {
  sec: number;
  min: number;
  hour: number;
  day: number;
  mon: number;
  year: number;
  wday: number;
}

const digits = (s: string): number | undefined => (/^[0-9]+$/.test(s) ? Number(s) : undefined);

/** IMF-fixdate: `Sun, 06 Nov 1994 08:49:37 GMT`. */
function imfFixdate(s: string): HttpDate | undefined {
  if (s.length !== 29 || s.slice(25) !== " GMT" || s[16] !== " " || s[19] !== ":" || s[22] !== ":")
    return undefined;
  const wday = DAYS.findIndex((d) => s.slice(0, 5) === `${d}, `) + 1;
  const mon = MONTHS.findIndex((m) => s.slice(7, 12) === ` ${m} `) + 1;
  const [sec, min, hour, day, year] = [
    digits(s.slice(23, 25)),
    digits(s.slice(20, 22)),
    digits(s.slice(17, 19)),
    digits(s.slice(5, 7)),
    digits(s.slice(12, 16)),
  ];
  if (!wday || !mon || sec === undefined || min === undefined || hour === undefined) return;
  if (day === undefined || year === undefined) return undefined;
  return { sec, min, hour, day, mon, year, wday };
}

/** RFC 850: `Sunday, 06-Nov-94 08:49:37 GMT`. */
function rfc850Date(s: string): HttpDate | undefined {
  if (s.length < 23) return undefined;
  const at = WEEKDAYS.findIndex((d) => s.startsWith(`${d}, `));
  if (at < 0) return undefined;
  const r = s.slice((WEEKDAYS[at] as string).length + 2);
  if (r.length !== 22 || r[9] !== " " || r[12] !== ":" || r[15] !== ":" || r.slice(18) !== " GMT")
    return undefined;
  const yy = digits(r.slice(7, 9));
  const mon = MONTHS.findIndex((m) => r.slice(2, 7) === `-${m}-`) + 1;
  const [sec, min, hour, day] = [
    digits(r.slice(16, 18)),
    digits(r.slice(13, 15)),
    digits(r.slice(10, 12)),
    digits(r.slice(0, 2)),
  ];
  if (yy === undefined || !mon || sec === undefined || min === undefined) return undefined;
  if (hour === undefined || day === undefined) return undefined;
  return { sec, min, hour, day, mon, year: yy < 70 ? 2000 + yy : 1900 + yy, wday: at + 1 };
}

/** asctime: `Sun Nov  6 08:49:37 1994`. */
function asctime(s: string): HttpDate | undefined {
  if (s.length !== 24 || s[10] !== " " || s[13] !== ":" || s[16] !== ":" || s[19] !== " ")
    return undefined;
  const day = s[8] === " " ? digits(s.slice(9, 10)) : digits(s.slice(8, 10));
  const mon = MONTHS.findIndex((m) => s.slice(4, 8) === `${m} `) + 1;
  const wday = DAYS.findIndex((d) => s.slice(0, 4) === `${d} `) + 1;
  const [sec, min, hour, year] = [
    digits(s.slice(17, 19)),
    digits(s.slice(14, 16)),
    digits(s.slice(11, 13)),
    digits(s.slice(20, 24)),
  ];
  if (day === undefined || !mon || !wday || sec === undefined || min === undefined) return;
  if (hour === undefined || year === undefined) return undefined;
  return { sec, min, hour, day, mon, year, wday };
}

/**
 * A date in an HTTP header, in ms since the epoch, as the `httpdate` crate reads it: ASCII, one of
 * the three formats, a real date of 1970 to 9999 on the weekday it names.
 */
export function httpDateMs(value: string): bigint | undefined {
  if (!isAscii(value)) return undefined;
  const s = value.replace(/^[\t-\r ]+|[\t-\r ]+$/g, "");
  const d = imfFixdate(s) ?? rfc850Date(s) ?? asctime(s);
  if (!d) return undefined;
  if (d.sec >= 60 || d.min >= 60 || d.hour >= 24 || d.day < 1 || d.day > 31) return undefined;
  if (d.mon < 1 || d.mon > 12 || d.year < 1970 || d.year > 9999) return undefined;
  const ms = Date.UTC(d.year, d.mon - 1, d.day, d.hour, d.min, d.sec);
  const t = new Date(ms);
  if (t.getUTCFullYear() !== d.year || t.getUTCMonth() !== d.mon - 1 || t.getUTCDate() !== d.day)
    return undefined;
  if (((t.getUTCDay() + 6) % 7) + 1 !== d.wday) return undefined;
  return BigInt(ms);
}

/**
 * Whether `If-None-Match` (weakly) or `If-Modified-Since` makes a match of a response with
 * `headers` a 304, as Miniflare decides.
 */
export function notModified(
  ifNoneMatch: string | undefined,
  ifModifiedSince: string | undefined,
  headers: HeaderList,
): boolean {
  const etagText = textOf(headers, "etag");
  const etag = etagText === undefined ? undefined : entityTag(etagText);
  if (
    ifNoneMatch !== undefined &&
    etag !== undefined &&
    (rustTrim(ifNoneMatch) === "*" || ifNoneMatch.split(",").some((t) => entityTag(t) === etag))
  )
    return true;
  const lastModified = textOf(headers, "last-modified");
  const modified = lastModified === undefined ? undefined : httpDateMs(lastModified);
  const since = ifModifiedSince === undefined ? undefined : httpDateMs(ifModifiedSince);
  return modified !== undefined && since !== undefined && modified <= since;
}

/** A delta-seconds value, read as JavaScript's `parseInt` reads it, in ms; 0 if it has no digits. */
function deltaMs(value: string | null | undefined): bigint {
  const v = rustTrimStart(value ?? "");
  const n = /^[0-9]*/.exec(v)?.[0] ?? "";
  const s = parseU64(n);
  if (s === undefined) return 0n;
  const ms = s * 1000n;
  return ms > U64_MAX ? U64_MAX : ms;
}

/** A `Cache-Control` directive: its name, lowercase, and its value, unquoted. */
function directive(part: string): [string, string | null] {
  const eq = part.indexOf("=");
  const name = eq < 0 ? part : part.slice(0, eq);
  const value = eq < 0 ? null : rustTrim(part.slice(eq + 1)).replace(/^"+|"+$/g, "");
  return [asciiLower(rustTrim(name)), value];
}

/**
 * How long, in ms, a response with `status` and `headers` stays fresh when put at `now`, in ms
 * since the epoch; `undefined` if it must not be stored. `authorization` is whether the put had
 * an `Authorization` header. `headers` become those to store: hop-by-hop ones are dropped, and
 * `private=set-cookie` drops `Set-Cookie`.
 *
 * This is what Miniflare asks of http-cache-semantics 4.1.1, as a shared cache that ignores the
 * request's `Cache-Control`. Not stored: `no-store`, `private`, `Set-Cookie`, an `Authorization`
 * without `public`, `s-maxage` or `must-revalidate`, a status it does not know, or one it does not
 * store by default and that has no freshness information. The lifetime is `s-maxage`, else
 * `max-age`, else `Expires` minus `Date`, else a tenth of the time since `Last-Modified`, less
 * `Age`; `immutable` makes it at least a day, `no-cache` 0.
 */
export function lifetime(
  status: number,
  headers: HeaderList,
  authorization: boolean,
  now: bigint,
): bigint | undefined {
  const raw = headers.get("cache-control");
  const cacheControl = raw === undefined ? undefined : lossy.decode(stringBytes(raw));
  const cc = new Map<string, string | null>();
  for (const part of (cacheControl ?? "").split(",")) {
    const [name, value] = directive(part);
    if (name !== "") cc.set(name, value);
  }
  if (cacheControl === undefined && textOf(headers, "pragma")?.includes("no-cache"))
    cc.set("no-cache", null);
  const connection = asciiLower(textOf(headers, "connection") ?? "");
  for (const name of [...HOP_BY_HOP, ...connection.split(",").map(rustTrim)]) headers.remove(name);
  if (cc.get("private") === "set-cookie") {
    cc.delete("private");
    headers.remove("set-cookie");
    const kept = (cacheControl ?? "")
      .split(",")
      .filter((part) => {
        const [name, value] = directive(part);
        return !(name === "private" && value === "set-cookie");
      })
      .join(",")
      .replace(new RegExp(`^[${WS},]+|[${WS},]+$`, "g"), "");
    const bytes = byteString(encoder.encode(kept));
    if (kept !== "" && VALUE.test(bytes)) headers.insert("cache-control", bytes);
    else headers.remove("cache-control");
  }
  const on = (name: string) => {
    const v = cc.get(name);
    return v !== undefined && (v === null || v !== "");
  };
  const expires = textOf(headers, "expires");
  const storable =
    KNOWN.has(status) &&
    !on("no-store") &&
    !on("private") &&
    !headers.has("set-cookie") &&
    (!authorization || on("must-revalidate") || on("public") || on("s-maxage")) &&
    (expires !== undefined ||
      on("max-age") ||
      on("s-maxage") ||
      on("public") ||
      BY_DEFAULT.has(status));
  if (!storable) return undefined;
  const age = deltaMs(textOf(headers, "age"));
  const fresh = (ms: bigint) => (ms > age ? ms - age : 0n);
  if (on("no-cache") || on("proxy-revalidate")) return 0n;
  const maxAge = ["s-maxage", "max-age"].find(on);
  if (maxAge) return fresh(deltaMs(cc.get(maxAge)));
  const min = on("immutable") ? DAY_MS : 0n;
  const date = textOf(headers, "date");
  const served = (date === undefined ? undefined : httpDateMs(date)) ?? now;
  if (expires !== undefined) {
    const e = httpDateMs(expires);
    if (e === undefined || e < served) return 0n;
    const d = e - served;
    return fresh(d > min ? d : min);
  }
  const lastModified = textOf(headers, "last-modified");
  const modified = lastModified === undefined ? undefined : httpDateMs(lastModified);
  const heuristic = modified !== undefined && served > modified ? (served - modified) / 10n : 0n;
  return fresh(heuristic > min ? heuristic : min);
}

// =======================================================================================
// The service

/** A match's answer: an entry's response, or one of its ranges, or a 304 or a 416. */
export interface CacheAnswer extends ResponseHead {
  /** The body as stored (content-encoded as it was put); null for none (304). */
  body: ReadableStream<Uint8Array> | null;
}

/** What a match asks with (the request's headers as text, as the service reads them). */
export interface CacheMatchRequest {
  range?: string;
  ifNoneMatch?: string;
  ifModifiedSince?: string;
}

const drafts = { nonce: 0 };
/** A name for this process, as workerd's drafts carry its pid. */
const processId =
  (globalThis as { process?: { pid?: number } }).process?.pid ??
  crypto.getRandomValues(new Uint32Array(1))[0];

/** An async iterator's next chunk, or undefined at its end. */
async function nextChunk(it: AsyncIterator<Uint8Array>): Promise<Uint8Array | undefined> {
  const r = await it.next();
  return r.done ? undefined : r.value;
}

/** Reads `it` to its end, as workerd drains a body it refuses. */
async function drain(it: AsyncIterator<Uint8Array>): Promise<void> {
  while ((await nextChunk(it)) !== undefined);
}

/**
 * The bytes of `it` gathered until a head's blank line, or until more than `limit` bytes were
 * read without one: the buffer, its length and where the blank line starts.
 */
async function readHead(
  it: AsyncIterator<Uint8Array>,
  limit: number,
): Promise<{ buf: Uint8Array; length: number; end?: number }> {
  let buf = new Uint8Array(4096);
  let length = 0;
  for (;;) {
    const chunk = await nextChunk(it);
    if (chunk === undefined) return { buf, length };
    if (length + chunk.length > buf.length) {
      const grown = new Uint8Array(Math.max(buf.length * 2, length + chunk.length));
      grown.set(buf.subarray(0, length));
      buf = grown;
    }
    const from = length;
    buf.set(chunk, length);
    length += chunk.length;
    const end = blankLine(buf, length, from);
    if (end !== undefined) return { buf, length, end };
    if (length > limit) return { buf, length };
  }
}

/** A stream of `chunks`, read as it is pulled (with `highWaterMark` 0, not before). */
function streamOf(
  chunks: AsyncIterable<Uint8Array>,
  highWaterMark?: number,
): ReadableStream<Uint8Array> {
  const it = chunks[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>(
    {
      async pull(ctl) {
        const r = await it.next();
        if (r.done) ctl.close();
        else ctl.enqueue(r.value);
      },
      async cancel() {
        await it.return?.();
      },
    },
    highWaterMark === undefined ? undefined : { highWaterMark },
  );
}

/**
 * Takes the lock of the entry `entry` (`<cache>/<key>`, as `entryName` names it) of a directory
 * several runtimes use at once: `shared` to read it, `exclusive` to replace or remove its file.
 * Resolves, once held, to the function that releases it.
 */
export type CacheEntryLock = (entry: string, mode: "shared" | "exclusive") => Promise<() => void>;

/** One version of an entry's file: its size, and its bytes read from that version alone. */
export interface CacheFile {
  size: number;
  /** `length` bytes from `start`; a read that cannot have them from this version fails. */
  read(start: number, length: number): AsyncIterable<Uint8Array>;
}

/** Opens the file `path` of a cache directory, if there is one. */
export type CacheFileOpener = (path: string) => Promise<CacheFile | undefined>;

/** An entry's file as `files` reads it: its size now, and its bytes when they are read. */
function filesApiOpener(files: FilesApi): CacheFileOpener {
  return async (path) => {
    const stats = await files.stats(path);
    if (stats?.kind !== "file") return undefined;
    return {
      size: stats.size ?? 0,
      read: (start, length) =>
        length > 0 ? files.read(path, { start, length }) : (async function* () {})(),
    };
  };
}

/** An entry a match found fresh: its response, where its body starts, and the file read. */
interface LoadedEntry {
  head: ResponseHead;
  start: number;
  size: number;
  file: CacheFile;
}

/** How long a match's body keeps its entry's lock while nothing reads it. */
const IDLE_HOLD_MS = 30_000;

/** `release`, made safe to call more than once. */
function once(release: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    release();
  };
}

/**
 * What the Cache API asks of its cache service (cache.ts): a directory of entries here, or one
 * kept by another thread (`startProjectShards`' main thread's, as a multithreaded workerd keeps
 * its cache services on its coordinator thread).
 */
export interface CacheService {
  get(key: string, request?: CacheMatchRequest): Promise<CacheAnswer | undefined>;
  /** 204 stored, 400 refused, 413 not stored, 500 an outcome that is unknown (which `put` ignores). */
  put(
    key: string,
    payload: AsyncIterable<Uint8Array>,
    authorization?: boolean,
  ): Promise<204 | 400 | 413 | 500>;
  /** Whether a fresh entry was there; undefined for an outcome that is unknown (`delete` fails). */
  purge(key: string): Promise<boolean | undefined>;
}

/**
 * Where records live, apart from what they mean (workerd's `Store`, services/cache.rs): in place
 * of a directory, the cluster's one cache across its nodes (cache-cluster.ts). A record is the
 * bytes of an entry's file, and a key an `entryName`. `undefined` is an outcome that is unknown, as
 * a remote store's can be.
 */
export interface CacheStore {
  /** The record of `key`, if there is one. */
  get(key: string): Promise<CacheFile | undefined>;
  /**
   * Writes `record`, a record of `key`, aside: a draft that `put` may store (one it does not is
   * dropped with its last reference). Fails as `record` fails.
   */
  draft(key: string, record: AsyncIterable<Uint8Array>): Promise<CacheFile>;
  /** Makes `draft` the record of `key`: whether it was stored. */
  put(key: string, draft: CacheFile): Promise<boolean | undefined>;
  /** Deletes the record of `key`: whether there was one fresh at `now` (ms since the epoch). */
  delete(key: string, now: bigint): Promise<boolean | undefined>;
  /** Drops a record of `key` found expired or corrupt. Not a write: what any reader may do. */
  expire(key: string): Promise<void>;
}

/**
 * Moves the entries of the cache in `from`'s `fromRoot`, a directory nothing uses meanwhile, into
 * the one in `into`'s `intoRoot`, then removes `fromRoot` (statewalker/cellb.dev#565: the caches
 * the threads of `startProjectShards` kept apart). An entry the target holds already stays as it
 * is; a draft (`.<name>…tmp`) is dropped. Each entry is written as a draft beside its place and
 * moved into it, so a move cut short leaves no partial entry: the next one finishes it. Where the
 * target is used meanwhile (a browser's shards and tabs), each entry moves under its exclusive
 * `lock`. The entries moved.
 */
export async function adoptCacheEntries(
  from: FilesApi,
  fromRoot: string,
  into: FilesApi,
  intoRoot: string,
  lock?: CacheEntryLock,
): Promise<number> {
  let moved = 0;
  const listed: { kind: string; path: string }[] = [];
  for await (const f of from.list(fromRoot, { recursive: true })) listed.push(f);
  for (const f of listed) {
    if (f.kind !== "file") continue;
    const name = f.path.slice(fromRoot.length + 1);
    // `<cache>/<key>`, as `entryName` names an entry.
    if (!/^(?:default|[0-9a-f]{64})\/[0-9a-f]{64}$/.test(name)) continue;
    const path = `${intoRoot}/${name}`;
    const release = await lock?.(name, "exclusive");
    try {
      if (!(await into.exists(path))) {
        const slash = path.lastIndexOf("/");
        const draft = `${path.slice(0, slash + 1)}.${path.slice(slash + 1)}.${processId}.${drafts.nonce++}.tmp`;
        await into.write(draft, from.read(f.path));
        if (!(await into.move(draft, path))) {
          await into.remove(draft).catch(() => {});
          throw new Error(`Cache: could not move ${f.path} to ${path}`);
        }
        moved++;
      }
    } finally {
      release?.();
    }
    await from.remove(f.path);
  }
  await from.remove(fromRoot);
  return moved;
}

/**
 * A cache service over a directory of `files` (`root`, `/cache` by default), or over another
 * `store` of its records (workerd's `cache` service over its `Store`; `files` then unused).
 */
export class CacheDirectory implements CacheService {
  readonly #dir: FilesApi | undefined;
  readonly #root: string;
  readonly #now: () => number;
  readonly #lock: CacheEntryLock | undefined;
  readonly #open: CacheFileOpener;
  readonly #store: CacheStore | undefined;

  /**
   * `lock`: the entries' locks, where several runtimes use the directory at once; `open`: how an
   * entry's file is opened for a match (by default, as `files` reads it: a head and a body read
   * apart, each from the file as it is then); `store`: where the records live, in place of the
   * directory (`files`, `root`, `lock` and `open` then unused).
   */
  constructor(
    files: FilesApi | undefined,
    opts: {
      root?: string;
      now?: () => number;
      lock?: CacheEntryLock;
      open?: CacheFileOpener;
      store?: CacheStore;
    } = {},
  ) {
    this.#dir = files;
    this.#root = (opts.root ?? "/cache").replace(/\/+$/, "");
    this.#now = opts.now ?? Date.now;
    this.#lock = opts.store ? undefined : opts.lock;
    this.#open =
      opts.open ??
      (files
        ? filesApiOpener(files)
        : async () => {
            throw new Error("the cache has no directory");
          });
    this.#store = opts.store;
  }

  /** The directory's files (a cache over a store has none, nor one a host gave no files). */
  get #files(): FilesApi {
    if (!this.#dir) throw new Error("the cache has no directory");
    return this.#dir;
  }

  /** Runs `fn` under the entry's exclusive lock (at once, without locks). */
  async #exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if (!this.#lock) return fn();
    const release = once(await this.#lock(key, "exclusive"));
    try {
      return await fn();
    } finally {
      release();
    }
  }

  #path(key: string): string {
    return `${this.#root}/${key}`;
  }

  #nowMs(): bigint {
    return BigInt(Math.floor(this.#now()));
  }

  /**
   * The entry of `key` (an `entryName`), if it is fresh at `now`: its response, where its body
   * starts, and the version of its file both are read from; `stale` for one that expired, or
   * that is not a record.
   */
  async #load(key: string, now: bigint): Promise<LoadedEntry | "stale" | undefined> {
    const file = await this.#open(this.#path(key));
    return file && this.#loadFile(file, now);
  }

  /** The entry a record holds, if it is fresh at `now` (workerd's `load`). */
  async #loadFile(file: CacheFile, now: bigint): Promise<LoadedEntry | "stale"> {
    const it = file.read(0, file.size)[Symbol.asyncIterator]();
    let read: Awaited<ReturnType<typeof readHead>>;
    try {
      // As workerd reads a record's head: 4 KiB at a time, until more than MAX_HEAD were read.
      read = await readHead(it, LOAD_BOUND - 1);
    } finally {
      await it.return?.();
    }
    const end = read.end !== undefined && read.end + 4 <= LOAD_BOUND ? read.end : undefined;
    const head = end === undefined ? undefined : parseRecord(read.buf.subarray(0, end), now);
    if (!head || end === undefined) return "stale";
    const start = end + 4;
    return { head, start, size: Math.max(0, file.size - start), file };
  }

  /** Removes the entry of `key`, which expired at `now` or is no record, if it still is. */
  async #removeStale(key: string, now: bigint): Promise<void> {
    const path = this.#path(key);
    if (!this.#lock) {
      await this.#files.remove(path);
      return;
    }
    // A put may have moved another entry into place since it was read.
    await this.#exclusive(key, async () => {
      if ((await this.#load(key, now)) === "stale") await this.#files.remove(path);
    });
  }

  /** `length` bytes of the entry's body from `first`. */
  #body(file: CacheFile, start: number, first: number, length: number): AsyncIterable<Uint8Array> {
    if (length === 0) return (async function* () {})();
    return file.read(start + first, length);
  }

  /**
   * A match's body as a stream. With locks, it holds the entry's shared lock from its first read
   * to its last (no put or delete then replaces the file it reads, as workerd's open descriptor
   * keeps reading a file renamed over), and lets it go after IDLE_HOLD_MS without a read.
   */
  #stream(key: string, body: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
    const lock = this.#lock;
    if (!lock) return streamOf(body);
    return streamOf(
      (async function* () {
        const release = once(await lock(key, "shared"));
        let idle: ReturnType<typeof setTimeout> | undefined;
        try {
          for await (const chunk of body) {
            idle = setTimeout(release, IDLE_HOLD_MS);
            yield chunk;
            clearTimeout(idle);
          }
        } finally {
          clearTimeout(idle);
          release();
        }
      })(),
      0,
    );
  }

  /** A match of the entry of `key` (`entryName`): its answer, or undefined for a miss. */
  async get(key: string, request: CacheMatchRequest = {}): Promise<CacheAnswer | undefined> {
    const now = this.#nowMs();
    const store = this.#store;
    let entry: LoadedEntry | "stale" | undefined;
    if (store) {
      const file = await store.get(key);
      entry = file && (await this.#loadFile(file, now));
      if (entry === "stale") {
        await store.expire(key);
        return undefined;
      }
    } else {
      const release = this.#lock ? once(await this.#lock(key, "shared")) : undefined;
      try {
        entry = await this.#load(key, now);
      } finally {
        release?.();
      }
    }
    if (entry === "stale") {
      await this.#removeStale(key, now);
      return undefined;
    }
    if (!entry) return undefined;
    const { head, start, size, file } = entry;
    const headers = head.headers;
    headers.insert("cf-cache-status", "HIT");
    const ranges = request.range === undefined ? [] : parseRanges(request.range, size);
    if (ranges === undefined) {
      headers.remove("content-length");
      headers.insert("content-range", `bytes */${size}`);
      return {
        status: 416,
        text: "Range Not Satisfiable",
        headers,
        body: streamOf((async function* () {})()),
      };
    }
    if (notModified(request.ifNoneMatch, request.ifModifiedSince, headers)) {
      headers.remove("content-length");
      return { status: 304, text: "Not Modified", headers, body: null };
    }
    if (ranges.length === 0) {
      headers.insert("content-length", `${size}`);
      return { ...head, headers, body: this.#stream(key, this.#body(file, start, 0, size)) };
    }
    if (ranges.length === 1) {
      const [first, last] = ranges[0] as [number, number];
      headers.insert("content-range", `bytes ${first}-${last}/${size}`);
      headers.insert("content-length", `${last - first + 1}`);
      return {
        status: 206,
        text: "Partial Content",
        headers,
        body: this.#stream(key, this.#body(file, start, first, last - first + 1)),
      };
    }
    return this.#multipart(key, file, start, size, headers, ranges);
  }

  /** Several ranges of the entry's body as `multipart/byteranges`. */
  #multipart(
    key: string,
    file: CacheFile,
    start: number,
    size: number,
    headers: HeaderList,
    ranges: [number, number][],
  ): CacheAnswer {
    const random = crypto.getRandomValues(new Uint8Array(16));
    const boundary = `workerd-boundary-${bytesToHex(random)}`;
    const contentType = headers.get("content-type");
    const parts = ranges.map(([first, last]) => {
      let head = `--${boundary}\r\n`;
      if (contentType !== undefined) head += `Content-Type: ${contentType}\r\n`;
      head += `Content-Range: bytes ${first}-${last}/${size}\r\n\r\n`;
      return { head: stringBytes(head), first, length: last - first + 1 };
    });
    const close = encoder.encode(`--${boundary}--`);
    const length = parts.reduce((n, p) => n + p.head.length + p.length + 2, 0) + close.length;
    headers.insert("content-type", `multipart/byteranges; boundary=${boundary}`);
    headers.insert("content-length", `${length}`);
    const body = this.#body.bind(this);
    return {
      status: 206,
      text: "Partial Content",
      headers,
      body: this.#stream(
        key,
        (async function* () {
          for (const p of parts) {
            yield p.head;
            yield* body(file, start, p.first, p.length);
            yield encoder.encode("\r\n");
          }
          yield close;
        })(),
      ),
    };
  }

  /**
   * A put of the entry of `key` (`entryName`): `payload` is the response serialized as HTTP/1.1,
   * its body as it is sent (still content-encoded). `authorization`: the request had an
   * `Authorization` header. The status workerd's service answers: 204 stored (or, for a response
   * fresh for no time, the entry deleted), 413 not stored, 400 a head that does not parse or a
   * body that is not its `Content-Length`.
   */
  async put(
    key: string,
    payload: AsyncIterable<Uint8Array>,
    authorization = false,
  ): Promise<204 | 400 | 413 | 500> {
    const it = payload[Symbol.asyncIterator]();
    // As workerd reads a payload's head in 64 KiB chunks, up to just past MAX_HEAD.
    const read = await readHead(it, MAX_HEAD);
    const head = read.end === undefined ? undefined : parseHead(read.buf.subarray(0, read.end));
    if (!head || read.end === undefined) {
      await drain(it);
      return 400;
    }
    const rest = read.buf.slice(read.end + 4, read.length);
    const now = this.#nowMs();
    const ttl = lifetime(head.status, head.headers, authorization, now);
    // An unreadable length matches no body.
    const lengthValue = head.headers.get("content-length");
    const length =
      lengthValue === undefined
        ? undefined
        : VISIBLE.test(lengthValue)
          ? (parseU64(lengthValue) ?? null)
          : null;
    if (ttl === undefined || (length != null && length > BigInt(MAX_ENTRY))) {
      await drain(it);
      return 413;
    }
    const store = this.#store;
    if (ttl === 0n) {
      await drain(it);
      if (store) return (await store.delete(key, now)) === undefined ? 500 : 204;
      await this.#exclusive(key, () => this.#delete(key, now));
      return 204;
    }
    const expires = now + ttl > U64_MAX ? U64_MAX : now + ttl;
    const record = recordHead(expires, head);
    // A head `get` could not read back is refused, as an unparsed one is.
    if (record.length > MAX_HEAD) {
      await drain(it);
      return 400;
    }
    let size = rest.length;
    let tooLarge = false;
    async function* written(): AsyncGenerator<Uint8Array> {
      yield record;
      if (rest.length) yield rest;
      for (;;) {
        if (size > MAX_ENTRY) {
          tooLarge = true;
          throw new Error("Payload Too Large");
        }
        const chunk = await nextChunk(it);
        if (chunk === undefined) return;
        size += chunk.length;
        yield chunk;
      }
    }
    const mismatched = () => length !== undefined && (length === null || length !== BigInt(size));
    if (store) {
      let spooled: CacheFile;
      try {
        spooled = await store.draft(key, written());
      } catch (e) {
        if (!tooLarge) throw e;
        await drain(it);
        return 413;
      }
      if (mismatched()) return 400;
      const stored = await store.put(key, spooled);
      return stored === true ? 204 : stored === false ? 413 : 500;
    }
    const files = this.#files;
    const path = this.#path(key);
    const slash = path.lastIndexOf("/");
    const draft = `${path.slice(0, slash + 1)}.${path.slice(slash + 1)}.${processId}.${drafts.nonce++}.tmp`;
    try {
      await files.write(draft, written());
    } catch (e) {
      await files.remove(draft).catch(() => {});
      // Whatever error the files report for the stopped write.
      if (tooLarge) {
        await drain(it);
        return 413;
      }
      throw e;
    }
    if (mismatched()) {
      await files.remove(draft).catch(() => {});
      return 400;
    }
    if (!(await this.#exclusive(key, () => files.move(draft, path)))) {
      await files.remove(draft).catch(() => {});
      throw new Error(`Cache: could not store ${path}`);
    }
    return 204;
  }

  /** Deletes the entry of `key`: whether there was one fresh at `now`. */
  async #delete(key: string, now: bigint): Promise<boolean> {
    const path = this.#path(key);
    let line = new Uint8Array(0);
    for await (const chunk of this.#files.read(path, { start: 0, length: 24 })) {
      const joined = new Uint8Array(line.length + chunk.length);
      joined.set(line);
      joined.set(chunk, line.length);
      line = joined;
    }
    const e = expiry(line.subarray(0, 24));
    const fresh = e !== undefined && e > now;
    const removed = await this.#files.remove(path);
    return removed && fresh;
  }

  /**
   * A delete of the entry of `key` (`entryName`): whether a fresh one was there, without reading
   * it first (a read may miss where the entry lives); undefined for an outcome that is unknown.
   */
  purge(key: string): Promise<boolean | undefined> {
    if (this.#store) return this.#store.delete(key, this.#nowMs());
    return this.#exclusive(key, () => this.#delete(key, this.#nowMs()));
  }
}
