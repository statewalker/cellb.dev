/** How far into a document the router looks for where `<head>` starts (bytes). */
const SCAN_LIMIT = 64 * 1024;

/**
 * `res` with `tag` inserted as the first child of the document's `<head>`: after the `<head …>`
 * start tag; with none before `<body`, after `<html …>`, else after the doctype, else first.
 * The body streams: only the bytes up to that point are held. It works on bytes, so any
 * ASCII-compatible charset passes unchanged; a response it cannot safely change (not HTML, no
 * body, encoded, UTF-16) is returned as it is. A nonce in the response's CSP `script-src`
 * is copied onto the tag.
 */
export function injectHeadTag(res: Response, tag: (nonce?: string) => string): Response {
  const type = res.headers.get("content-type") ?? "";
  if (!/^\s*text\/html\b/i.test(type)) return res;
  if (/charset\s*=\s*"?utf-16/i.test(type)) return res;
  if (!res.body || res.status < 200 || [204, 205, 304].includes(res.status)) return res;
  const encoding = res.headers.get("content-encoding");
  if (encoding && encoding.toLowerCase() !== "identity") return res;
  const nonce = res.headers
    .get("content-security-policy")
    ?.match(/script-src[^;]*'nonce-([^']+)'/)?.[1];
  const insert = new TextEncoder().encode(tag(nonce));

  let held = new Uint8Array(0);
  let done = false;
  const body = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        if (done) return ctl.enqueue(chunk);
        const all = new Uint8Array(held.length + chunk.length);
        all.set(held);
        all.set(chunk, held.length);
        held = all;
        const at = insertionPoint(held, false);
        if (at !== undefined) flush(ctl, at);
      },
      flush(ctl) {
        if (!done) flush(ctl, insertionPoint(held, true) ?? null);
      },
    }),
  );
  /** `at` null: the document is left as it is. */
  function flush(ctl: TransformStreamDefaultController<Uint8Array>, at: number | null) {
    if (at === null) ctl.enqueue(held);
    else {
      ctl.enqueue(held.subarray(0, at));
      ctl.enqueue(insert);
      ctl.enqueue(held.subarray(at));
    }
    held = new Uint8Array(0);
    done = true;
  }
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * Where the tag goes in the first bytes of a document, undefined while more are needed, null to
 * leave the document as it is (UTF-16). `final`: no more bytes come.
 */
function insertionPoint(bytes: Uint8Array, final: boolean): number | null | undefined {
  if (bytes.length < 2 && !final) return undefined;
  if (bytes[0] === 0xfe || bytes[0] === 0xff) return null; // a UTF-16 BOM
  // Latin-1 decoding keeps one character per byte: indexes are byte offsets.
  const text = new TextDecoder("latin1").decode(bytes.subarray(0, SCAN_LIMIT)).toLowerCase();
  const head = startTagEnd(text, "head");
  if (head !== undefined) return head;
  const body = text.search(/<body[\s>/]/);
  if (!final && body < 0 && bytes.length < SCAN_LIMIT) return undefined;
  const before = body < 0 ? text : text.slice(0, body);
  const html = startTagEnd(before, "html");
  if (html !== undefined) return html;
  const doctype = before.match(/^(﻿|\xef\xbb\xbf)?\s*<!doctype[^>]*>/);
  if (doctype) return doctype[0].length;
  return bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
}

/** The offset after `<name …>`'s `>`, outside comments; undefined if absent or incomplete. */
function startTagEnd(text: string, name: string): number | undefined {
  // A comment not closed yet runs to the end of what has arrived: a `<head` in it is no tag.
  const re = new RegExp(`<!--[\\s\\S]*?(?:-->|$)|<${name}(?=[\\s>/])`, "g");
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[0].startsWith("<!--")) continue;
    // Attribute values may hold `>`: skip quoted strings.
    const rest = /^(?:[^>"']|"[^"]*"|'[^']*')*>/.exec(text.slice(m.index));
    return rest ? m.index + rest[0].length : undefined;
  }
  return undefined;
}
