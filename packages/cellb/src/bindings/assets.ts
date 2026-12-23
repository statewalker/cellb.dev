import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { noteBodyLength } from "../ws/body-length.js";
import { crossingFetch, type RedirectPolicy } from "../ws/workers-fetch.js";

/**
 * Static assets as `workerd serve` serves a project's `assets` (docs/services/static-assets.md):
 * a port of workerd's `src/rust/assets-router` (itself ported from workers-sdk's
 * workers-shared router and asset workers), checked against workerd 1.20261217.1 by the
 * static-assets, assets-api, assets-force and assets-drop scenarios.
 *
 * - routing: `run_worker_first` (`true`, or static routing rules with `!/` negations), then the
 *   assets' answer, else the Worker; with a Worker and no static routing, `not_found_handling`
 *   counts only for a navigation (`Sec-Fetch-Mode: navigate`, compatibility flag
 *   `assets_navigation_prefers_asset_serving`, on from 2025-04-01);
 * - `_redirects` (static rules by path, then dynamic ones; 200 rewrites), `_headers` (set,
 *   `! name` unset, `:placeholder`/`*` values), `.assetsignore` (always `_headers`,
 *   `_redirects` and `.assetsignore` itself), `html_handling` and `base_path`;
 * - a method other than GET and HEAD on an asset → 405; nothing → 404 with an empty body;
 * - an asset: strong ETag, workerd's (`<SipHash-1-3 of the path>-<size>-<mtime in ns>`, in hex;
 *   the SHA-256 of the bytes for a file whose source has no mtime), If-None-Match (also weak) → 304, `Cache-Control: public, max-age=0, must-revalidate`
 *   unless the request has `Authorization` or `Range`, a `Range` answered with the whole file
 *   (status 200), Content-Type by extension (none for an unknown one).
 *
 * Not ported: the `/cdn-cgi\` backslash redirect (a Request's URL has no backslashes left).
 * Not sent, as by `workerd serve`: Miniflare's `debug` header (`X-Mf-Additional-Response-Log`),
 * which the router adds only when its config says `debug`, never set from a wrangler file.
 */
export interface AssetsConfig {
  directory?: string;
  binding?: string;
  html_handling?: HtmlHandling;
  not_found_handling?: "single-page-application" | "404-page" | "none";
  run_worker_first?: boolean | string[];
  base_path?: string;
}

type HtmlHandling = "auto-trailing-slash" | "force-trailing-slash" | "drop-trailing-slash" | "none";

export interface AssetsOptions {
  /** The compiled `assets_navigation_prefers_asset_serving` flag (default on). */
  navigationPrefersAssetServing?: boolean;
  /** Warnings about `_headers`, `_redirects` and `.assetsignore`, as workerd prints them. */
  warn?: (message: string) => void;
  /** The Worker's compatibility flags `env.ASSETS.fetch()` follows redirects under. */
  redirects?: RedirectPolicy;
}

/**
 * An asset: its bytes, with its modification time (ns since the epoch) when its source has one,
 * as workerd's ETag hashes it.
 */
export type AssetFile = Uint8Array | { bytes: Uint8Array; modified: bigint };

/** File path ("/about.html") → the file. */
export type AssetFiles = Map<string, AssetFile>;

/** An asset's bytes. */
export const assetBytes = (f: AssetFile): Uint8Array =>
  ArrayBuffer.isView(f) ? (f as Uint8Array) : f.bytes;

const U64 = (1n << 64n) - 1n;
const rotl = (x: bigint, b: bigint) => ((x << b) | (x >> (64n - b))) & U64;

/** Rust's `DefaultHasher` (SipHash-1-3, keys 0) of `bytes`. */
export function sipHash13(bytes: Uint8Array): bigint {
  let v0 = 0x736f6d6570736575n;
  let v1 = 0x646f72616e646f6dn;
  let v2 = 0x6c7967656e657261n;
  let v3 = 0x7465646279746573n;
  const round = () => {
    v0 = (v0 + v1) & U64;
    v1 = rotl(v1, 13n) ^ v0;
    v0 = rotl(v0, 32n);
    v2 = (v2 + v3) & U64;
    v3 = rotl(v3, 16n) ^ v2;
    v0 = (v0 + v3) & U64;
    v3 = rotl(v3, 21n) ^ v0;
    v2 = (v2 + v1) & U64;
    v1 = rotl(v1, 17n) ^ v2;
    v2 = rotl(v2, 32n);
  };
  const n = bytes.length;
  const end = n - (n % 8);
  for (let i = 0; i < end; i += 8) {
    let m = 0n;
    for (let j = 7; j >= 0; j--) m = (m << 8n) | BigInt(bytes[i + j]);
    v3 ^= m;
    round();
    v0 ^= m;
  }
  let b = BigInt(n & 0xff) << 56n;
  for (let j = n - 1; j >= end; j--) b |= BigInt(bytes[j]) << BigInt(8 * (j - end));
  v3 ^= b;
  round();
  v0 ^= b;
  v2 ^= 0xffn;
  round();
  round();
  round();
  return (v0 ^ v1 ^ v2 ^ v3) & U64;
}

/**
 * workerd's ETag of the asset at `path` (services/assets/mod.rs `etag`): the hash of the path as
 * Rust's `str::hash` feeds it (its bytes, then 0xFF), the size and the mtime in ns, in hex. A
 * time before 1970 is 0 there (`duration_since(UNIX_EPOCH)` fails, `map_or(0, …)`).
 */
export function workerdAssetEtag(path: string, size: number, modified: bigint): string {
  const utf8 = new TextEncoder().encode(path);
  const fed = new Uint8Array(utf8.length + 1);
  fed.set(utf8);
  fed[utf8.length] = 0xff;
  const nanos = modified < 0n ? 0n : modified;
  return `${sipHash13(fed).toString(16)}-${size.toString(16)}-${nanos.toString(16)}`;
}

// ---------------------------------------------------------------------------------------------
// serve.rs: Content-Type by extension

const TYPES: Record<string, string> = {
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  cjs: "text/javascript",
  json: "application/json",
  map: "application/json",
  jsonld: "application/ld+json",
  webmanifest: "application/manifest+json",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  ics: "text/calendar",
  xml: "application/xml",
  rss: "application/rss+xml",
  atom: "application/atom+xml",
  svg: "image/svg+xml",
  png: "image/png",
  apng: "image/apng",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/vnd.microsoft.icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  eot: "application/vnd.ms-fontobject",
  wasm: "application/wasm",
  pdf: "application/pdf",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  flac: "audio/flac",
  mp4: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
  mov: "video/quicktime",
};

/** The Content-Type of `path`, by its extension, with a charset for text. */
export function contentType(path: string): string | undefined {
  const i = path.lastIndexOf(".");
  const t = TYPES[(i < 0 ? "" : path.slice(i + 1)).toLowerCase()];
  if (!t) return undefined;
  return t.startsWith("text/") ? `${t}; charset=utf-8` : t;
}

// ---------------------------------------------------------------------------------------------
// Helpers

type Header = [name: string, value: string];
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
const utf8Length = (s: string) => new TextEncoder().encode(s).byteLength;
/** `prefix` and `part`, if `part` is there and not empty. */
const affix = (prefix: string, part: string | undefined | null) => (part ? `${prefix}${part}` : "");
/** A URL's query without its `?` (Rust url's `query()`), or undefined. */
const queryOf = (url: URL) => (url.search ? url.search.slice(1) : undefined);
const fragmentOf = (url: URL) => (url.hash ? url.hash.slice(1) : undefined);

function collapseSlashes(s: string): string {
  return s.replace(/\/{2,}/g, "/");
}

/** `decodeURIComponent` on each segment, keeping one it would throw on; runs of `/` collapsed. */
export function decodePath(pathname: string): string {
  const decode = (segment: string) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  };
  return collapseSlashes(pathname.split("/").map(decode).join("/"));
}

/** `encodeURIComponent` on each segment. */
export function encodePath(pathname: string): string {
  return pathname
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");
}

// ---------------------------------------------------------------------------------------------
// base_path.rs

class BasePath {
  readonly value: string;
  constructor(value = "/") {
    this.value = value;
  }

  static normalize(value: string): BasePath {
    const colon = value.indexOf(":");
    const scheme = colon < 0 ? "" : value.slice(0, colon);
    const hasScheme = /^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme);
    const checks: [boolean, string][] = [
      [value === "", "The value must not be empty."],
      [value.startsWith("//") || hasScheme, "The value must be a pathname, not a URL."],
      [value.includes("\\"), "The value must not contain backslashes."],
      [
        // biome-ignore lint/suspicious/noControlCharactersInRegex: the check is about them
        /[\u0000-\u001f\u007f]/.test(value),
        "The value must not contain control characters.",
      ],
      [/[?#]/.test(value), "The value must not contain query strings or fragments."],
      [value.includes("%"), "The value must not contain percent-encoded sequences."],
    ];
    for (const [invalid, message] of checks)
      if (invalid) throw new Error(`Invalid assets base_path: ${message}`);
    const segments: string[] = [];
    for (const s of value.split("/")) {
      if (s === "" || s === ".") continue;
      if (s === "..") segments.pop();
      else segments.push(s);
    }
    return segments.length ? new BasePath(`/${segments.join("/")}/`) : new BasePath();
  }

  isRoot() {
    return this.value === "/";
  }

  withoutTrailingSlash(): string | undefined {
    const base = this.value.slice(0, -1);
    return base === "" ? undefined : base;
  }

  strip(path: string): string | undefined {
    const base = this.withoutTrailingSlash();
    if (base === undefined) return path;
    if (path === base) return "/";
    return path.startsWith(this.value) ? path.slice(base.length) : undefined;
  }

  add(path: string): string {
    const base = this.withoutTrailingSlash();
    if (base === undefined) return path;
    return path === "/" ? this.value : `${base}${path}`;
  }
}

// ---------------------------------------------------------------------------------------------
// rules.rs

interface Redirect {
  status: number;
  to: string;
}

interface HeaderRule {
  set: Header[];
  unset: string[];
}

/** `*` is a splat, `:name` a placeholder, which in the host does not match a `.`. */
function compileRule(rule: string): RegExp | undefined {
  const tokens = /\*|:[A-Za-z][A-Za-z0-9_]*/g;
  let hostEnd = 0;
  if (rule.startsWith("https://")) {
    const i = rule.slice("https://".length).indexOf("/");
    if (i >= 0) hostEnd = i + "https://".length;
  }
  let pattern = "^";
  let last = 0;
  for (const m of rule.matchAll(tokens)) {
    pattern += escapeRegex(rule.slice(last, m.index));
    if (m[0] === "*") pattern += "(?<splat>.*)";
    else if (m.index < hostEnd) pattern += `(?<${m[0].slice(1)}>[^/.]+)`;
    else pattern += `(?<${m[0].slice(1)}>[^/]+)`;
    last = m.index + m[0].length;
  }
  try {
    return new RegExp(`${pattern}${escapeRegex(rule.slice(last))}$`);
  } catch {
    return undefined;
  }
}

class RulesMatcher<T> {
  readonly rules: [crossHost: boolean, re: RegExp, value: T][] = [];
  constructor(rules: [string, T][]) {
    for (const [rule, value] of rules) {
      const re = compileRule(rule);
      if (re) this.rules.push([rule.startsWith("https://"), re, value]);
    }
  }

  *matches(hostname: string, pathname: string): Generator<[T, [string, string][]]> {
    const absolute = `https://${hostname}${pathname}`;
    for (const [crossHost, re, value] of this.rules) {
      const m = re.exec(crossHost ? absolute : pathname);
      if (!m) continue;
      yield [
        value,
        Object.entries(m.groups ?? {}).filter((e): e is [string, string] => e[1] !== undefined),
      ];
    }
  }
}

function replacer(value: string, replacements: [string, string][]): string {
  return replacements.reduce((v, [name, r]) => v.split(`:${name}`).join(r), value);
}

function applyHeaders(
  rules: RulesMatcher<HeaderRule>,
  hostname: string,
  pathname: string,
  headers: Header[],
): Header[] {
  const set = new Set<string>();
  for (const [rule, replacements] of rules.matches(hostname, pathname)) {
    for (const name of rule.unset)
      headers = headers.filter(([n]) => n.toLowerCase() !== name.toLowerCase());
    for (const [name, value] of rule.set) {
      if (!set.has(name.toLowerCase())) {
        set.add(name.toLowerCase());
        headers = headers.filter(([n]) => n.toLowerCase() !== name.toLowerCase());
      }
      headers.push([name, replacer(value, replacements)]);
    }
  }
  return headers;
}

function resolveLocation(request: URL, target: string): string {
  const to = new URL(target, request);
  if (!to.search) to.search = request.search;
  if (to.origin !== request.origin) return to.href;
  return `${to.pathname}${affix("?", queryOf(to))}${affix("#", fragmentOf(to))}`;
}

class Redirects {
  readonly #static: Map<string, [line: number, Redirect]>;
  readonly #dynamic: RulesMatcher<Redirect>;
  constructor(staticRules: [string, [number, Redirect]][], dynamicRules: [string, Redirect][]) {
    this.#static = new Map(staticRules);
    this.#dynamic = new RulesMatcher(dynamicRules);
  }

  /** A static rule, the first declared of one with the host and one without, else the first dynamic one. */
  find(url: URL): Redirect | undefined {
    const withHost = `https://${url.hostname}${affix(":", url.port)}${url.pathname}`;
    const candidates = [withHost, url.pathname]
      .map((k) => this.#static.get(k))
      .filter((r) => r !== undefined)
      .sort((a, b) => a[0] - b[0]);
    if (candidates.length) return { ...candidates[0][1] };
    const first = this.#dynamic.matches(url.hostname, url.pathname).next();
    if (first.done) return undefined;
    const [redirect, replacements] = first.value;
    const to = replacer(redirect.to, replacements).trim();
    const sep = to.indexOf("://");
    const hasScheme = sep > 0 && /^[A-Za-z0-9_]+$/.test(to.slice(0, sep));
    return { status: redirect.status, to: hasScheme ? to : collapseSlashes(to) };
  }
}

// ---------------------------------------------------------------------------------------------
// parse.rs: _headers, _redirects and run_worker_first, with workers-sdk's messages

const MAX_LINE_LENGTH = 2000;
const MAX_HEADER_RULES = 100;
const MAX_DYNAMIC_REDIRECT_RULES = 100;
const MAX_STATIC_REDIRECT_RULES = 2000;
const MAX_ROUTES_RULES = 100;
const MAX_ROUTES_RULE_LENGTH = 100;

interface Invalid {
  line?: string;
  lineNumber?: number;
  message: string;
}

function extractPathname(path: string, target: boolean): string | undefined {
  const slash = path.startsWith("/") ? "" : "/";
  let url: URL;
  try {
    url = new URL(`relative://${slash}${path}`);
  } catch {
    return undefined;
  }
  const query = target ? queryOf(url) : undefined;
  const fragment = target ? fragmentOf(url) : undefined;
  return `${url.pathname}${affix("?", query)}${affix("#", fragment)}`;
}

function urlHost(token: string): [string, string] | undefined {
  if (!token.startsWith("https://")) return undefined;
  const rest = token.slice("https://".length).replace(/^\/+/, "");
  const i = rest.indexOf("/");
  const [host, path] = i < 0 ? [rest, ""] : [rest.slice(0, i), rest.slice(i + 1)];
  return host ? [host, path] : undefined;
}

class RuleError extends Error {}

function validateUrl(token: string, onlyRelative: boolean, target: boolean): string {
  const hostPath = urlHost(token);
  if (hostPath) {
    const [host, path] = hostPath;
    if (onlyRelative)
      throw new RuleError(`Only relative URLs are allowed. Skipping absolute URL ${token}.`);
    const c = host.lastIndexOf(":");
    const port = c < 0 ? undefined : host.slice(c + 1);
    if (!target && port && /^\d+$/.test(port))
      throw new RuleError(`Specifying ports is not supported. Skipping absolute URL ${token}.`);
    const p = extractPathname(path, target);
    if (p === undefined) throw new RuleError(`Error parsing URL segment ${token}. Skipping.`);
    return `https://${host}${p}`;
  }
  const t = token.startsWith("/") || !onlyRelative ? token : `/${token}`;
  if (t.startsWith("/")) {
    const p = extractPathname(t, target);
    if (p === undefined) throw new RuleError(`Error parsing URL segment ${t}. Skipping.`);
    return p;
  }
  throw new RuleError(
    onlyRelative
      ? "URLs should begin with a forward-slash."
      : 'URLs should either be relative (e.g. begin with a forward-slash), or use HTTPS (e.g. begin with "https://").',
  );
}

const hasPlaceholder = (path: string) => /:[A-Za-z]/.test(path);
const isTokenName = (name: string) => /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/.test(name);

function noMultipleWildcards(path: string): void {
  const wildcards = path.split("*").length - 1;
  if (wildcards > 1)
    throw new RuleError(
      `Only one wildcard is allowed per rule. Use a named placeholder (e.g. :project) instead. Skipping ${path}.`,
    );
  if (wildcards > 0 && /:splat(?![A-Za-z0-9_])/.test(path))
    throw new RuleError(
      `Cannot combine a wildcard * with a :splat placeholder because wildcards are converted to :splat at runtime. Skipping ${path}.`,
    );
}

function parseHeaders(input: string): { rules: [string, HeaderRule][]; invalid: Invalid[] } {
  const lines = input.split("\n");
  const rules: [string, HeaderRule][] = [];
  const invalid: Invalid[] = [];
  let rule: { path: string; rule: HeaderRule; line: string } | undefined;
  let skipUntilNextPath = false;
  const push = (r: NonNullable<typeof rule>, lineNumber: number | undefined) => {
    if (!r.rule.set.length && !r.rule.unset.length)
      invalid.push({ line: r.line, lineNumber, message: "No headers specified" });
    else rules.push([r.path, r.rule]);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const n = i + 1;
    if (!line || line.startsWith("#")) continue;
    if (utf8Length(line) > MAX_LINE_LENGTH) {
      invalid.push({
        message: `Ignoring line ${n} as it exceeds the maximum allowed length of ${MAX_LINE_LENGTH}.`,
      });
      continue;
    }
    const first = line.split(/\s/)[0];
    if (line.startsWith("/") || first.indexOf("://") > 0) {
      skipUntilNextPath = false;
      if (rules.length >= MAX_HEADER_RULES) {
        invalid.push({
          message: `Maximum number of rules supported is ${MAX_HEADER_RULES}. Skipping remaining ${lines.length - i} lines of file.`,
        });
        break;
      }
      if (rule) push(rule, n);
      rule = undefined;
      try {
        const path = validateUrl(line, false, false);
        noMultipleWildcards(path);
        rule = { path, rule: { set: [], unset: [] }, line };
      } catch (e) {
        invalid.push({ line, lineNumber: n, message: (e as Error).message });
        skipUntilNextPath = true;
      }
      continue;
    }
    if (skipUntilNextPath) continue;
    const colon = line.indexOf(":");
    if (colon < 0) {
      if (!rule)
        invalid.push({
          line,
          lineNumber: n,
          message: "Expected a path beginning with at least one forward-slash",
        });
      else if (line.startsWith("! ")) rule.rule.unset.push(line.slice(2));
      else
        invalid.push({
          line,
          lineNumber: n,
          message: "Expected a colon-separated header pair (e.g. name: value)",
        });
      continue;
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    let message: string;
    if (name.includes(" ")) message = "Header name cannot include spaces";
    else if (!name) message = "No header name specified";
    else if (!isTokenName(name)) message = "Header name can only include token characters";
    else if (!value) message = "No header value specified";
    else if (rule) {
      const existing = rule.rule.set.find(([k]) => k === name);
      if (existing) existing[1] = `${existing[1]}, ${value}`;
      else rule.rule.set.push([name, value]);
      continue;
    } else message = `Path should come before header (${name}: ${value})`;
    invalid.push({ line, lineNumber: n, message });
  }
  if (rule) push(rule, undefined);
  return { rules, invalid };
}

function parseRedirects(
  input: string,
  htmlHandling: HtmlHandling,
): { rules: [string, number, Redirect][]; invalid: Invalid[] } {
  const lines = input.split("\n");
  const rules: [string, number, Redirect][] = [];
  const seen = new Set<string>();
  const invalid: Invalid[] = [];
  let staticRules = 0;
  let dynamicRules = 0;
  let canCreateStaticRule = true;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const n = i + 1;
    const fail = (message: string) => invalid.push({ line, lineNumber: n, message });
    if (!line || line.startsWith("#")) continue;
    if (utf8Length(line) > MAX_LINE_LENGTH) {
      invalid.push({
        message: `Ignoring line ${n} as it exceeds the maximum allowed length of ${MAX_LINE_LENGTH}.`,
      });
      continue;
    }
    // An inline comment starts with whitespace and `#`.
    const comment = /\s#/.exec(line);
    const tokens = line
      .slice(0, comment ? comment.index + 1 : line.length)
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length < 2 || tokens.length > 3) {
      fail(`Expected exactly 2 or 3 whitespace-separated tokens. Got ${tokens.length}.`);
      continue;
    }
    const statusText = tokens[2] ?? "302";
    let from: string;
    try {
      from = validateUrl(tokens[0], true, false);
    } catch (e) {
      fail((e as Error).message);
      continue;
    }
    if (canCreateStaticRule && !from.includes("*") && !hasPlaceholder(from)) {
      staticRules++;
      if (staticRules > MAX_STATIC_REDIRECT_RULES) {
        invalid.push({
          message: `Maximum number of static rules supported is ${MAX_STATIC_REDIRECT_RULES}. Skipping line.`,
        });
        continue;
      }
    } else {
      dynamicRules++;
      canCreateStaticRule = false;
      if (dynamicRules > MAX_DYNAMIC_REDIRECT_RULES) {
        invalid.push({
          message: `Maximum number of dynamic rules supported is ${MAX_DYNAMIC_REDIRECT_RULES}. Skipping remaining ${lines.length - i} lines of file.`,
        });
        break;
      }
    }
    let to: string;
    try {
      to = validateUrl(tokens[1], false, true);
    } catch (e) {
      fail((e as Error).message);
      continue;
    }
    const status = /^\d+$/.test(statusText) ? Number(statusText) : Number.NaN;
    if (![200, 301, 302, 303, 307, 308].includes(status)) {
      fail(`Valid status codes are 200, 301, 302 (default), 303, 307, or 308. Got ${statusText}.`);
      continue;
    }
    const toIndex = to.endsWith("/index") || to.endsWith("/index.html");
    const absolute = urlHost(to) !== undefined;
    if (
      !absolute &&
      toIndex &&
      (from.endsWith("/*") || (from.endsWith("/") && htmlHandling !== "none"))
    ) {
      fail(
        "Infinite loop detected in this rule and has been ignored. This will cause a redirect to strip `.html` or `/index` and end up triggering this rule again. Please fix or remove this rule to silence this warning.",
      );
      continue;
    }
    if (seen.has(from)) {
      fail(`Ignoring duplicate rule for path ${from}.`);
      continue;
    }
    seen.add(from);
    if (status === 200 && absolute) {
      fail(`Proxy (200) redirects can only point to relative paths. Got ${to}`);
      continue;
    }
    rules.push([from, n, { status, to }]);
  }
  return { rules, invalid };
}

/** The user Worker's rules and the assets' (`!/…`), or a startup error. */
function staticRouting(input: string[]): { user: string[]; asset: string[] } {
  if (!input.length)
    throw new Error("No `run_worker_first` rules were provided; must provide at least 1 rule.");
  if (input.length > MAX_ROUTES_RULES) {
    const distinct = new Set(input).size;
    const d = distinct < input.length ? `(${distinct} distinct) ` : "";
    throw new Error(
      `Too many \`run_worker_first\` rules were provided; ${input.length} rules provided ${d}exceeds max of ${MAX_ROUTES_RULES}.`,
    );
  }
  const rawAsset: string[] = [];
  const asset: string[] = [];
  const user: string[] = [];
  const errors: string[] = [];
  for (const rule of input) {
    if (rule.startsWith("!/")) {
      asset.push(rule.slice(1));
      rawAsset.push(rule);
    } else if (rule.startsWith("/")) user.push(rule);
    else if (rule.startsWith("!")) errors.push(`'${rule}': negative rules must start with '!/'`);
    else errors.push(`'${rule}': rules must start with '/' or '!/'`);
  }
  if (asset.length && !user.length)
    throw new Error(
      "Only negative `run_worker_first` rules were provided; must provide at least 1 non-negative rule",
    );
  const validate = (rules: string[]) => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const rule of rules) {
      if (rule.length > MAX_ROUTES_RULE_LENGTH)
        out.push(
          `'${rule}': all rules must be less than ${MAX_ROUTES_RULE_LENGTH} characters in length`,
        );
      if (seen.has(rule)) out.push(`'${rule}': rule is a duplicate; rules must be unique`);
      seen.add(rule);
      if (rule.endsWith("*")) {
        const prefix = rule.slice(0, -1);
        for (const other of rules)
          if (other !== rule && other.startsWith(prefix))
            out.push(`'${other}': rule '${rule}' makes it redundant`);
      }
    }
    return out;
  };
  errors.push(...validate(user), ...validate(rawAsset));
  if (errors.length)
    throw new Error(`Invalid routes in \`run_worker_first\`:\n${errors.join("\n")}`);
  return { user, asset };
}

function warnInvalid(warn: (m: string) => void, kind: string, file: string, invalid: Invalid[]) {
  if (!invalid.length) return;
  const list = invalid.map(({ line, lineNumber, message }) =>
    line !== undefined
      ? `  ${message}\n    at ${file}${lineNumber !== undefined ? `:${lineNumber}` : ""} | ${line}`
      : `  ${message}`,
  );
  warn(`Found ${invalid.length} invalid ${kind} rule(s):\n${list.join("\n")}`);
}

function compiles(rule: string, file: string, warn: (m: string) => void): boolean {
  const ok = compileRule(rule) !== undefined;
  if (!ok) warn(`Skipping the ${file} rule ${rule}: it cannot be compiled.`);
  return ok;
}

function constructRedirects(text: string, htmlHandling: HtmlHandling, warn: (m: string) => void) {
  const { rules, invalid } = parseRedirects(text, htmlHandling);
  warnInvalid(warn, "redirect", "_redirects", invalid);
  const staticRules: [string, [number, Redirect]][] = [];
  let dynamicRules: [string, Redirect][] = [];
  for (const [from, line, redirect] of rules) {
    if (!dynamicRules.length && !from.includes("*") && !hasPlaceholder(from))
      staticRules.push([from, [line, redirect]]);
    else dynamicRules.push([from, redirect]);
  }
  dynamicRules = dynamicRules.filter(([from]) => compiles(from, "_redirects", warn));
  return new Redirects(staticRules, dynamicRules);
}

function constructHeaders(text: string, warn: (m: string) => void) {
  const { rules, invalid } = parseHeaders(text);
  warnInvalid(warn, "header", "_headers", invalid);
  let out: [string, HeaderRule][] = [];
  for (const [path, rule] of rules) {
    const existing = out.find(([p]) => p === path);
    if (existing) existing[1] = rule;
    else out.push([path, rule]);
  }
  out = out.filter(([path]) => compiles(path, "_headers", warn));
  return new RulesMatcher(out);
}

// ---------------------------------------------------------------------------------------------
// ignore.rs: .assetsignore

function trimEnd(line: string): string {
  const trimmed = line.trimEnd();
  const rest = line.slice(trimmed.length);
  return rest && trimmed.endsWith("\\") ? line.slice(0, trimmed.length + 1) : trimmed;
}

function globRegex(pattern: string): string {
  const p = [...pattern];
  let re = "";
  for (let i = 0; i < p.length; i++) {
    let end = -1;
    for (let j = i + 2; j < p.length; j++)
      if (p[j] === "]") {
        end = j;
        break;
      }
    const c = p[i];
    if (c === "*" && p[i + 1] === "*") {
      i++;
      if (p[i + 1] === "/") {
        i++;
        re += "(?:.*/)?";
      } else re += ".*";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[" && end >= 0) {
      let body = p.slice(i + 1, end).join("");
      if (body.startsWith("!")) body = `^${body.slice(1)}`;
      re += `[${body.replace(/\\/g, "\\\\").replace(/\[/g, "\\[")}]`;
      i = end;
    } else if (c === "\\" && i + 1 < p.length) {
      i++;
      re += escapeRegex(p[i]);
    } else re += escapeRegex(c);
  }
  return re;
}

class IgnoreMatcher {
  readonly #patterns: [negate: boolean, dirOnly: boolean, re: RegExp][] = [];
  constructor(patterns: string, warn: (m: string) => void) {
    const text = patterns.startsWith("\ufeff") ? patterns.slice(1) : patterns;
    for (const raw of ["/.assetsignore", "/_redirects", "/_headers", ...text.split("\n")]) {
      let line = trimEnd(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
      if (!line || line.startsWith("#")) continue;
      const negate = line.startsWith("!");
      if (negate) line = line.slice(1);
      const dirOnly = line.endsWith("/");
      if (dirOnly) line = line.slice(0, -1);
      const glob = globRegex(line.startsWith("/") ? line.slice(1) : line);
      try {
        const re = new RegExp(line.includes("/") ? `^${glob}$` : `^(?:.*/)?${glob}$`);
        this.#patterns.push([negate, dirOnly, re]);
      } catch {
        warn(`Skipping the .assetsignore pattern ${line}: it cannot be compiled.`);
      }
    }
  }

  ignored(pathname: string): boolean {
    const segments = pathname.split("/").filter(Boolean);
    for (let i = 1; i <= segments.length; i++) {
      const path = segments.slice(0, i).join("/");
      const dir = i < segments.length;
      let ignored = false;
      for (const [negate, dirOnly, re] of this.#patterns)
        if ((!dirOnly || dir) && re.test(path)) ignored = !negate;
      if (ignored) return true;
    }
    return false;
  }
}

/** The files that say how assets are served: never served, but a build carries them. */
const ASSET_RULE_FILES = ["/.assetsignore", "/_headers", "/_redirects"];

/**
 * The files of an assets directory to publish: all but those its `.assetsignore` lists, which
 * `wrangler deploy` does not upload either.
 */
export function publishedAssets<F extends { bytes: Uint8Array }>(
  files: Map<string, F>,
): Map<string, F> {
  const text = files.get("/.assetsignore");
  if (!text) return files;
  // An unusable pattern is warned about where the assets are served.
  const ignore = new IgnoreMatcher(new TextDecoder().decode(text.bytes), () => {});
  return new Map(
    [...files].filter(([path]) => ASSET_RULE_FILES.includes(path) || !ignore.ignored(path)),
  );
}

// ---------------------------------------------------------------------------------------------
// intent.rs: what the assets answer

interface Asset {
  /** The file, relative to the directory, starting with `/`. */
  path: string;
  status: number;
  /** Whether `not_found_handling` chose it. */
  notFound: boolean;
}

type Intent = { asset: Asset } | { redirect: string };

interface IntentConfig {
  htmlHandling: HtmlHandling;
  notFoundHandling: "single-page-application" | "404-page" | "none";
  hasStaticRouting: boolean;
  navigationPrefersAssetServing: boolean;
}

type AssetResponse =
  | { kind: "no-intent" }
  | { kind: "redirect"; status: number; location: string }
  | { kind: "method-not-allowed" }
  | { kind: "not-found" }
  | { kind: "asset"; asset: Asset };

type Exists = (path: string) => Asset | undefined;
type Step = [file: string, destination: string | undefined];

/** The steps `getIntent` tries for `p` under `html_handling`, in order. */
function steps(p: string, h: HtmlHandling): Step[] {
  const serve = (file: string): Step => [file, undefined];
  const to = (file: string, destination: string): Step => [file, destination];
  let suffix = "";
  let x = "";
  for (const s of ["/index", "/index.html", "/", ".html"])
    if (p.endsWith(s)) {
      suffix = s;
      x = p.slice(0, -s.length);
      break;
    }
  const [xs, xh, xi] = [`${x}/`, `${x}.html`, `${x}/index.html`];
  const [ps, ph, pi] = [`${p}/`, `${p}.html`, `${p}index.html`];
  if (h === "none") return [serve(p)];
  let out: Step[] = [];
  if (h === "auto-trailing-slash") {
    if (suffix === "/index") out = [serve(p), to(ph, xs), to(xh, x)];
    else if (suffix === "/index.html") out = [to(p, xs), to(xh, x)];
    else if (suffix === "/") out = [serve(pi), to(xh, x)];
    else if (suffix === ".html") out = [to(p, x), to(xi, xs)];
  } else if (h === "force-trailing-slash") {
    if (suffix === "/index") out = [serve(p), to(ph, xs), to(xh, xs)];
    else if (suffix === "/index.html") out = [to(p, xs), to(xh, xs)];
    else if (suffix === "/") out = [serve(pi), serve(xh)];
    else if (suffix === ".html") out = [to(p, xs), serve(p), to(xi, xs)];
  } else {
    if (suffix === "/index" && p === "/index") out = [serve(p), to("/index.html", "/")];
    else if (suffix === "/index") out = [serve(p), to(xh, x), to(ph, x)];
    else if (suffix === "/index.html" && p === "/index.html") out = [to(p, "/")];
    else if (suffix === "/index.html") out = [to(p, x), serve(p), to(xh, x)];
    else if (suffix === "/" && p === "/") out = [serve("/index.html")];
    else if (suffix === "/" || suffix === ".html") out = [to(xh, x), to(xi, x)];
  }
  const pi_ = `${p}/index.html`;
  if (h === "force-trailing-slash") out.push(serve(p), to(ph, ps), to(pi_, ps));
  else if (h === "auto-trailing-slash") out.push(serve(p), serve(ph), to(pi_, ps));
  else out.push(serve(p), serve(ph), serve(pi_));
  return out;
}

function intentOf(
  pathname: string,
  config: IntentConfig,
  exists: Exists,
  skip: boolean,
): Intent | undefined {
  for (const [file, destination] of steps(pathname, config.htmlHandling)) {
    if (destination === undefined) {
      const asset = exists(file);
      if (asset) return { asset };
    } else {
      const r = safeRedirect(file, destination, config, exists, skip);
      if (r) return r;
    }
  }
  return notFound(pathname, config, exists);
}

/**
 * A redirect to `destination`, if nothing is there and it resolves to the asset `file` is.
 * workerd compares their ETags, which hash the path: the same file.
 */
function safeRedirect(
  file: string,
  destination: string,
  config: IntentConfig,
  exists: Exists,
  skip: boolean,
): Intent | undefined {
  if (skip || exists(destination)) return undefined;
  const target = intentOf(destination, config, exists, true);
  if (!target || !("asset" in target)) return undefined;
  const f = exists(file);
  return f && f.path === target.asset.path ? { redirect: destination } : undefined;
}

function notFound(pathname: string, config: IntentConfig, exists: Exists): Intent | undefined {
  const found = (path: string, status: number) => {
    const asset = exists(path);
    return asset ? { asset: { ...asset, status, notFound: true } } : undefined;
  };
  if (config.notFoundHandling === "single-page-application") return found("/index.html", 200);
  if (config.notFoundHandling === "404-page")
    for (let i = pathname.lastIndexOf("/"); i >= 0; i = pathname.lastIndexOf("/", i - 1)) {
      const r = found(`${pathname.slice(0, i)}/404.html`, 404);
      if (r) return r;
      if (i === 0) break;
    }
  return undefined;
}

function baseRootIntent(
  decoded: string,
  basePath: BasePath,
  config: IntentConfig,
  exists: Exists,
): Intent | undefined {
  let destination: string | undefined;
  if (
    config.htmlHandling === "auto-trailing-slash" ||
    config.htmlHandling === "force-trailing-slash"
  )
    destination = basePath.withoutTrailingSlash() === decoded ? "/" : undefined;
  else if (config.htmlHandling === "drop-trailing-slash")
    destination = !basePath.isRoot() && decoded === basePath.value ? "" : undefined;
  if (destination === undefined || !exists("/index.html")) return undefined;
  return { redirect: destination };
}

// ---------------------------------------------------------------------------------------------
// mitigations.rs

function blocksImageHref(req: Request, url: URL): boolean {
  if (url.pathname !== "/_image") return false;
  const href = url.searchParams.get("href");
  if (!href || href.length <= 2 || !href.startsWith("//")) return false;
  let other = false;
  try {
    other = new URL(`https:${href}`).hostname !== url.hostname;
  } catch {}
  return other && req.headers.get("sec-fetch-dest") !== "image";
}

function filtersNextImageResponse(req: Request, url: URL): boolean {
  const u = url.searchParams.get("url");
  return (
    url.pathname.endsWith("/_next/image") &&
    !!u &&
    !u.startsWith("/") &&
    (req.method !== "GET" || req.headers.get("sec-fetch-dest") !== "image")
  );
}

function shouldBlockImageResponse(status: number, contentType: string): boolean {
  return (
    status !== 304 &&
    (contentType === "" ||
      contentType.includes(",") ||
      !(contentType.startsWith("image/") || contentType.split(";")[0] === "text/plain"))
  );
}

const blocked = () =>
  new Response("Blocked", {
    status: 403,
    headers: { "content-type": "text/plain;charset=UTF-8", "content-length": "7" },
  });

// ---------------------------------------------------------------------------------------------

const decoder = new TextDecoder();

/**
 * The hex SHA-256 of `bytes`: WebCrypto's, native (a few ms for an app's MB bundle, where noble's
 * JS took 40–50 ms in a fresh worker, statewalker/cellb.dev#483), or noble's where a realm has no
 * `crypto.subtle` (a page served over plain HTTP).
 */
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return bytesToHex(sha256(bytes));
  return bytesToHex(new Uint8Array(await subtle.digest("SHA-256", bytes as BufferSource)));
}

/** A path segment workerd serves a file under (`is_entry_name`). */
const isEntryName = (s: string) => s !== "" && s !== "." && s !== ".." && !s.includes("\0");

type Decision = Response | { worker: true; filterImageResponse: boolean };

export function createAssets(
  files: AssetFiles,
  config: AssetsConfig,
  hasWorker: boolean,
  options: AssetsOptions = {},
) {
  const warn = options.warn ?? (() => {});
  const bytesOf = (path: string) => {
    const f = files.get(path);
    return f === undefined ? undefined : assetBytes(f);
  };
  const text = (path: string) => {
    const bytes = bytesOf(path);
    return bytes === undefined ? undefined : decoder.decode(bytes);
  };
  let userRules: RegExp[] = [];
  let assetRules: RegExp[] = [];
  let ahead = false;
  const rwf = config.run_worker_first;
  if (Array.isArray(rwf)) {
    const { user, asset } = staticRouting(rwf);
    // `*` is the only special character.
    const globs = (rules: string[]) =>
      rules.map((r) => new RegExp(`^${r.split("*").map(escapeRegex).join(".*")}$`));
    userRules = globs(user);
    assetRules = globs(asset);
  } else ahead = rwf === true;
  const htmlHandling = config.html_handling ?? "auto-trailing-slash";
  const basePath =
    config.base_path === undefined ? new BasePath() : BasePath.normalize(config.base_path);
  const redirects = constructRedirects(text("/_redirects") ?? "", htmlHandling, warn);
  const headerRules = constructHeaders(text("/_headers") ?? "", warn);
  const ignore = new IgnoreMatcher(text("/.assetsignore") ?? "", warn);
  const intentConfig: IntentConfig = {
    htmlHandling,
    notFoundHandling: config.not_found_handling ?? "none",
    hasStaticRouting: Array.isArray(rwf),
    navigationPrefersAssetServing: options.navigationPrefersAssetServing ?? true,
  };

  // Each file's, once, on its first request: a new runtime (a restart, a tab's shard) hashes
  // its app's bundles again.
  const etags = new Map<string, Promise<string>>();
  const etagOf = (path: string) => {
    let e = etags.get(path);
    if (!e) {
      const f = files.get(path) as AssetFile;
      e = ArrayBuffer.isView(f)
        ? sha256Hex(f as Uint8Array).then((hex) => `"${hex}"`)
        : Promise.resolve(`"${workerdAssetEtag(path, f.bytes.byteLength, f.modified)}"`);
      etags.set(path, e);
    }
    return e;
  };
  const exists: Exists = (path) => {
    if (!path.startsWith("/") || !path.slice(1).split("/").every(isEntryName)) return undefined;
    if (ignore.ignored(path) || !files.has(path)) return undefined;
    return { path, status: 200, notFound: false };
  };

  const customHeaders = (url: URL, headers: Header[]) =>
    applyHeaders(headerRules, url.hostname, url.pathname, headers);

  const respond = (
    req: Request,
    url: URL,
    redirect: Redirect | undefined,
    config: IntentConfig,
  ): AssetResponse => {
    const pathname = url.pathname;
    const decoded = decodePath(pathname);
    if (basePath.strip(decoded) === undefined) return { kind: "no-intent" };
    let rewrite: URL | undefined;
    if (redirect?.status === 200) rewrite = new URL(redirect.to, url);
    else if (redirect)
      return {
        kind: "redirect",
        status: [301, 303, 307, 308].includes(redirect.status) ? redirect.status : 302,
        location: resolveLocation(url, redirect.to),
      };
    const path = rewrite ? rewrite.pathname : pathname;
    const dec = rewrite ? decodePath(rewrite.pathname) : decoded;
    const noIntent: AssetResponse = rewrite ? { kind: "not-found" } : { kind: "no-intent" };
    const assetPath = basePath.strip(dec);
    if (assetPath === undefined) return noIntent;
    const intent =
      (rewrite ? undefined : baseRootIntent(dec, basePath, config, exists)) ??
      intentOf(assetPath, config, exists, false);
    if (!intent) return noIntent;
    if (req.method !== "GET" && req.method !== "HEAD") return { kind: "method-not-allowed" };
    const destination =
      "redirect" in intent ? encodePath(basePath.add(intent.redirect)) : encodePath(dec);
    if ("asset" in intent && destination === path) return { kind: "asset", asset: intent.asset };
    return {
      kind: "redirect",
      status: 307,
      location: `${destination}${affix("?", queryOf(url))}`,
    };
  };

  const serve = async (req: Request, url: URL, asset: Asset): Promise<Response> => {
    const bytes = bytesOf(asset.path) as Uint8Array;
    const etag = await etagOf(asset.path);
    const head: Header[] = [["ETag", etag]];
    const type = contentType(asset.path);
    if (type) head.push(["Content-Type", type]);
    if (!req.headers.has("authorization") && !req.headers.has("range"))
      head.push(["Cache-Control", "public, max-age=0, must-revalidate"]);
    const headers = new Headers();
    for (const [k, v] of customHeaders(url, head)) headers.append(k, v);
    const ifNoneMatch = req.headers.get("if-none-match") ?? "";
    if (ifNoneMatch === etag || ifNoneMatch === `W/${etag}`)
      return new Response(null, { status: 304, headers });
    headers.set("content-length", String(bytes.byteLength));
    const res = new Response(req.method === "HEAD" ? null : (bytes as BodyInit), {
      status: asset.status,
      headers,
    });
    // A server frames it with its length (body-length.ts), as workerd's asset server.
    noteBodyLength(res.body, bytes.byteLength);
    return res;
  };

  const answer = (url: URL, status: number, head: Header[]) => {
    const headers = new Headers();
    for (const [k, v] of customHeaders(url, head)) headers.append(k, v);
    headers.set("content-length", "0");
    return new Response(null, { status, headers });
  };

  /** What the assets do with `req`: a response, or the user Worker. */
  const decide = async (req: Request, serveOnly: boolean): Promise<Decision> => {
    const url = new URL(req.url);
    let route: "user" | "asset" | "undecided" = "asset";
    if (!serveOnly) {
      if (assetRules.some((r) => r.test(url.pathname))) route = "asset";
      else if (userRules.some((r) => r.test(url.pathname)) || ahead) route = "user";
      else route = "undecided";
    }
    const userWorker = (): Decision => {
      if (!hasWorker) throw new Error("Fetch for user worker without having a user worker binding");
      if (blocksImageHref(req, url)) return blocked();
      return { worker: true, filterImageResponse: filtersNextImageResponse(req, url) };
    };
    if (route === "user") return userWorker();
    const redirect = redirects.find(url);
    let response: AssetResponse;
    if (route === "undecided" && hasWorker) {
      const navigation = req.headers.get("sec-fetch-mode") === "navigate";
      const canFetchConfig =
        intentConfig.hasStaticRouting || (intentConfig.navigationPrefersAssetServing && navigation)
          ? intentConfig
          : { ...intentConfig, notFoundHandling: "none" as const };
      const canFetch = respond(req, url, redirect, canFetchConfig);
      if (canFetch.kind === "no-intent") return userWorker();
      response =
        canFetchConfig === intentConfig ? canFetch : respond(req, url, redirect, intentConfig);
    } else response = respond(req, url, redirect, intentConfig);
    switch (response.kind) {
      case "redirect":
        return answer(url, response.status, [["Location", response.location]]);
      case "method-not-allowed":
        return answer(url, 405, []);
      case "not-found":
      case "no-intent":
        return answer(url, 404, []);
      case "asset":
        return serve(req, url, response.asset);
    }
  };

  /** The asset router. `undefined` = not an asset: hand the request to the Worker. */
  const route = async (req: Request): Promise<Response | undefined> => {
    const d = await decide(req, false);
    return d instanceof Response ? d : undefined;
  };

  return {
    route,
    /** The project's fetch: the assets, or `worker` where they send the request to it. */
    async fetch(req: Request, worker: (req: Request) => Promise<Response>): Promise<Response> {
      const d = await decide(req, false);
      if (d instanceof Response) return d;
      const res = await worker(req);
      if (
        d.filterImageResponse &&
        shouldBlockImageResponse(res.status, res.headers.get("content-type") ?? "")
      )
        return blocked();
      return res;
    },
    /**
     * The `env.ASSETS` binding: the assets alone, whatever `run_worker_first` says; its answers
     * are workerd's Responses to Worker code (statewalker/cellb.dev#530), as a Fetcher gives them
     * (statewalker/cellb.dev#274): with their reason phrase, the request's URL, immutable headers,
     * a redirect followed as the request asks (statewalker/cellb.dev#532: `/dir` to `/dir/`).
     */
    binding: {
      fetch: crossingFetch(async (req) => (await decide(req, true)) as Response, options.redirects),
    },
  };
}
