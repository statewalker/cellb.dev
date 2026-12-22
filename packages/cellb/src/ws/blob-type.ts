/**
 * The `type` of a body's Blob (`blob()` of a Request or a Response) as workerd's Body::blob gives
 * it with blob_standard_mime_type (on from 2024-06-03): the body's `Content-Type` read as the
 * Fetch standard's "extract a MIME type" and serialized, its parameter values in their own case
 * (`text/plain;charset=UTF-8`), "" when nothing parses. The host's Blob lower-cases its type whole
 * (`text/plain;charset=utf-8`), so a Blob whose type differs gets workerd's as a property of its
 * own. A port of workerd's src/workerd/util/mimetype (lib.rs, parse.rs, serialize.rs), with its
 * quirks: `\` is a token character, a parameter value takes no 0xFF byte, and `boundary` is written
 * after a space. It reads the header's bytes, as the host holds them (fetch-text.ts: the UTF-8 of
 * the text, one character per byte), and gives their text, as jsg makes a string of bytes.
 */

import { hostGet, utf8Text } from "./fetch-text.js";

const TOKEN_PUNCTUATION = "!#$%&'*+\\-.^_`|~";

const isWhitespace = (c: number) => c === 0x0d || c === 0x0a || c === 0x09 || c === 0x20;

const isTokenChar = (c: number) =>
  (c >= 0x30 && c <= 0x39) ||
  (c >= 0x41 && c <= 0x5a) ||
  (c >= 0x61 && c <= 0x7a) ||
  TOKEN_PUNCTUATION.includes(String.fromCharCode(c));

const isParamValueChar = (c: number) =>
  c === 0x09 || (c >= 0x20 && c <= 0x7e) || (c >= 0x80 && c < 0xff);

function isToken(s: string): boolean {
  if (s === "") return false;
  for (let i = 0; i < s.length; i++) if (!isTokenChar(s.charCodeAt(i))) return false;
  return true;
}

function isParamValue(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (!isParamValueChar(s.charCodeAt(i))) return false;
  return true;
}

function skipLeadingWhitespace(s: string): string {
  let i = 0;
  while (i < s.length && isWhitespace(s.charCodeAt(i))) i++;
  return s.slice(i);
}

function trimTrailingWhitespace(s: string): string {
  let end = s.length;
  while (end > 0 && isWhitespace(s.charCodeAt(end - 1))) end--;
  return s.slice(0, end);
}

interface Essence {
  readonly type: string;
  readonly subtype: string;
}

/** A MIME type's type and subtype, and the text of its parameters (parse.rs `parse_essence`). */
function parseEssence(input: string): { essence: Essence; params: string } | undefined {
  const s = skipLeadingWhitespace(input);
  const slash = s.indexOf("/");
  if (slash < 0) return undefined;
  const type = s.slice(0, slash);
  if (!isToken(type)) return undefined;
  const rest = s.slice(slash + 1);
  const semicolon = rest.indexOf(";");
  const subtype = trimTrailingWhitespace(semicolon < 0 ? rest : rest.slice(0, semicolon));
  if (!isToken(subtype)) return undefined;
  return { essence: { type, subtype }, params: semicolon < 0 ? "" : rest.slice(semicolon + 1) };
}

/** A quoted string's value, after its opening quote, and what follows it (`collect_quoted_string`). */
function collectQuotedString(input: string): [value: string, rest: string] {
  let special = 0;
  while (special < input.length && input[special] !== '"' && input[special] !== "\\") special++;
  if (special === input.length) return [input, ""];
  if (input[special] === '"') return [input.slice(0, special), input.slice(special + 1)];
  let value = input.slice(0, special);
  let i = special;
  while (i < input.length) {
    if (input[i] === '"') return [value, input.slice(i + 1)];
    if (input[i] === "\\" && i + 1 === input.length) return [`${value}\\`, ""];
    if (input[i] === "\\") i++;
    value += input[i];
    i++;
  }
  return [value, ""];
}

/** Each parameter of `input` that parses, in order (`parse_params`). */
function parseParams(input: string, param: (name: string, value: string) => void): void {
  let s = input;
  for (;;) {
    s = skipLeadingWhitespace(s);
    let delimiter = 0;
    while (delimiter < s.length && s[delimiter] !== ";" && s[delimiter] !== "=") delimiter++;
    if (delimiter === s.length) return;
    if (s[delimiter] === ";") {
      s = s.slice(delimiter + 1);
      continue;
    }
    const name = s.slice(0, delimiter);
    s = s.slice(delimiter + 1);
    if (!isToken(name)) {
      const semicolon = s.indexOf(";");
      if (semicolon < 0) return;
      s = s.slice(semicolon + 1);
      continue;
    }
    if (s === "") return;
    if (s[0] === '"') {
      const [value, rest] = collectQuotedString(s.slice(1));
      if (isParamValue(value)) param(name, value);
      const semicolon = rest.indexOf(";");
      if (semicolon < 0) return;
      s = rest.slice(semicolon + 1);
    } else {
      const semicolon = s.indexOf(";");
      const value = trimTrailingWhitespace(semicolon < 0 ? s : s.slice(0, semicolon));
      if (value !== "" && isParamValue(value)) param(name, value);
      if (semicolon < 0) return;
      s = s.slice(semicolon + 1);
    }
  }
}

const isCharset = (name: string) => name.toLowerCase() === "charset";

function hasCharset(params: string): boolean {
  let found = false;
  parseParams(params, (name) => {
    found ||= isCharset(name);
  });
  return found;
}

function emitCharset(params: string, param: (name: string, value: string) => void): void {
  let done = false;
  parseParams(params, (name, value) => {
    if (!done && isCharset(name)) {
      done = true;
      param("charset", value);
    }
  });
}

/** Where the next MIME type of a header value starts: a comma outside quotes (`find_next_separator`). */
function nextSeparator(input: string): number {
  let i = 0;
  while (i < input.length) {
    const escaped = i > 0 && input[i - 1] === "\\";
    if (input[i] === '"' && !escaped) {
      i++;
      while (i < input.length && (input[i] !== '"' || input[i - 1] === "\\")) i++;
    } else if (input[i] === "," && !escaped) return i;
    i++;
  }
  return -1;
}

interface Candidate {
  readonly essence: Essence;
  readonly params: string;
  readonly hasCharset: boolean;
  readonly charsetFrom: string | undefined;
}

const sameEssence = (a: Essence, b: Essence) =>
  a.type.toLowerCase() === b.type.toLowerCase() &&
  a.subtype.toLowerCase() === b.subtype.toLowerCase();

/** The MIME type a header value names, its parameters given to `param` (parse.rs `extract`). */
function extract(value: string, param: (name: string, value: string) => void): Essence | undefined {
  let input = value;
  let current: Candidate | undefined;
  while (input !== "") {
    const comma = nextSeparator(input);
    const part = comma < 0 ? input : input.slice(0, comma);
    const rest = comma < 0 ? undefined : input.slice(comma + 1);
    const parsed = parseEssence(part);
    if (parsed && !(parsed.essence.type === "*" && parsed.essence.subtype === "*")) {
      const { essence, params } = parsed;
      const inherited =
        current && sameEssence(current.essence, essence) ? current.charsetFrom : undefined;
      if (rest === undefined) {
        let ownCharset = false;
        parseParams(params, (name, v) => {
          ownCharset ||= isCharset(name);
          param(name, v);
        });
        if (!ownCharset && inherited !== undefined) emitCharset(inherited, param);
        return essence;
      }
      const charset = hasCharset(params);
      current = {
        essence,
        params,
        hasCharset: charset,
        charsetFrom: charset ? params : inherited,
      };
    }
    if (rest === undefined) break;
    input = rest;
  }
  if (!current) return undefined;
  parseParams(current.params, param);
  if (!current.hasCharset && current.charsetFrom !== undefined)
    emitCharset(current.charsetFrom, param);
  return current.essence;
}

/** A parameter value as serialize.rs writes it: a token as it is, else quoted. */
const serializedValue = (value: string) =>
  isToken(value) ? value : `"${value.replace(/["\\]/g, (c) => `\\${c}`)}"`;

/**
 * The type workerd's Body::blob gives a body whose `Content-Type` holds `contentType`'s bytes (one
 * character per byte), with blob_standard_mime_type: `MimeType::extract(contentType).toString()`,
 * "" when it names none, as text.
 */
export function standardBlobType(contentType: string | null): string {
  // the parameters by lower-cased name, the first value kept (MimeParamSink's upsert)
  const params = new Map<string, string>();
  const essence = extract(contentType ?? "", (name, value) => {
    const key = name.toLowerCase();
    if (!params.has(key)) params.set(key, value);
  });
  if (!essence) return "";
  let out = `${essence.type.toLowerCase()}/${essence.subtype.toLowerCase()}`;
  for (const [name, value] of params)
    out += `;${name === "boundary" ? " " : ""}${name}=${serializedValue(value)}`;
  return utf8Text(out);
}

type BlobMethod = (this: Request | Response) => Promise<Blob>;

/**
 * `proto`'s `blob()` (a Request's or a Response's prototype) as workerd's: the Blob's type is
 * `standardBlobType` of the body's `Content-Type`, read once the body is, as workerd reads it.
 */
export function blobTypeAsWorkerd(proto: object): void {
  const inherited = (proto as { blob?: BlobMethod }).blob;
  if (typeof inherited !== "function") return;
  let at: PropertyDescriptor | undefined;
  for (let p: object | null = proto; p && !at; p = Object.getPrototypeOf(p))
    at = Object.getOwnPropertyDescriptor(p, "blob");
  const method = {
    async blob(this: Request | Response): Promise<Blob> {
      const blob = await inherited.call(this);
      const type = standardBlobType(hostGet(this.headers, "content-type"));
      if (blob.type !== type)
        Object.defineProperty(blob, "type", { value: type, enumerable: false, configurable: true });
      return blob;
    },
  }.blob;
  Object.defineProperty(proto, "blob", { ...at, value: method });
}
