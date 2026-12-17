// A minimal HTTP/1.1 server on a byte stream: what an intercepted connection talks to. The guest
// believes it reached the host it dialled; each request it sends becomes a WHATWG Request for the
// intercept's fetcher, and the fetcher's Response streams back (chunked when it has no length).
// WinterTC APIs only: it runs in Node, in browsers and in workers alike.

const enc = new TextEncoder();
const dec = new TextDecoder("latin1");
const CRLF = enc.encode("\r\n");
/** The longest request head (request line and headers) accepted. */
const MAX_HEAD = 64 * 1024;
/** The largest request body accepted (it is buffered before the fetcher sees it). */
export const MAX_REQUEST_BODY = 64 * 1024 * 1024;

export interface ByteDuplex {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

/**
 * Buffered reads over a byte stream. Chunks are kept as they arrive and joined once per read
 * (never re-copied per chunk), so a large body costs time linear in its size.
 */
class Reader {
  #reader: ReadableStreamDefaultReader<Uint8Array>;
  #chunks: Uint8Array[] = [];
  #length = 0;
  #done = false;
  constructor(readable: ReadableStream<Uint8Array>) {
    this.#reader = readable.getReader();
  }
  async #more(): Promise<boolean> {
    if (this.#done) return false;
    const { value, done } = await this.#reader.read();
    if (done) {
      this.#done = true;
      return false;
    }
    if (value.length) {
      this.#chunks.push(value);
      this.#length += value.length;
    }
    return true;
  }
  /** The buffered bytes as one chunk (joined at most once per call that needs it). */
  #flat(): Uint8Array {
    if (this.#chunks.length > 1) this.#chunks = [concat(this.#chunks)];
    return this.#chunks[0] ?? new Uint8Array(0);
  }
  /** Bytes up to and including `delim`, or undefined at the end of the stream. */
  async until(delim: Uint8Array, max: number): Promise<Uint8Array | undefined> {
    let from = 0;
    for (;;) {
      const buf = this.#flat();
      const at = indexOf(buf, delim, from);
      if (at >= 0) return this.take(at + delim.length);
      if (buf.length > max) throw new HttpError(431, "request head too large");
      from = Math.max(0, buf.length - delim.length + 1);
      if (!(await this.#more())) {
        if (this.#length) throw new HttpError(400, "connection closed mid-request");
        return undefined;
      }
    }
  }
  async exactly(n: number): Promise<Uint8Array> {
    while (this.#length < n)
      if (!(await this.#more())) throw new HttpError(400, "connection closed mid-body");
    return this.take(n);
  }
  take(n: number): Uint8Array {
    const buf = this.#flat();
    const out = buf.slice(0, n);
    const rest = buf.subarray(n);
    this.#chunks = rest.length ? [rest] : [];
    this.#length = rest.length;
    return out;
  }
  /** The first byte, without consuming it; undefined at the end of the stream. */
  async peek(): Promise<number | undefined> {
    while (this.#length === 0) if (!(await this.#more())) return undefined;
    return this.#chunks[0][0];
  }
  cancel(): void {
    void this.#reader.cancel().catch(() => {});
  }
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function indexOf(hay: Uint8Array, needle: Uint8Array, from: number): number {
  outer: for (let i = from; i <= hay.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function readChunked(r: Reader): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const line = await r.until(CRLF, 1024);
    if (!line) throw new HttpError(400, "connection closed mid-body");
    const size = Number.parseInt(dec.decode(line).split(";")[0].trim(), 16);
    if (!Number.isFinite(size) || size < 0) throw new HttpError(400, "bad chunk size");
    if (size === 0) {
      // trailers, up to the empty line
      for (;;) {
        const t = await r.until(CRLF, MAX_HEAD);
        if (!t || t.length === 2) break;
      }
      return concat(parts);
    }
    total += size;
    if (total > MAX_REQUEST_BODY) throw new HttpError(413, "request body too large");
    parts.push(await r.exactly(size));
    await r.exactly(2);
  }
}

const NO_BODY_STATUS = new Set([101, 204, 205, 304]);
// framing and connection headers: this connection's own, never the fetcher's
const HOP = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "upgrade"]);

export interface Http1Options {
  /** "http" or "https": the scheme of the URLs the fetcher sees. */
  scheme: "http" | "https";
  /** Where the guest connected: the name it resolved, or the IP it dialled (the URLs' host). */
  host: string;
  port: number;
  /** The connection's first bytes, already read (protocol sniffing). */
  reader?: Reader;
}

/** Serves HTTP/1.1 on `conn`, sending each request to `handle`, until either side closes. */
export async function serveHttp1(
  conn: ByteDuplex,
  handle: (request: Request) => Promise<Response>,
  opts: Http1Options,
): Promise<void> {
  const r = opts.reader ?? new Reader(conn.readable);
  const w = conn.writable.getWriter();
  const defaultPort = opts.scheme === "https" ? 443 : 80;
  try {
    for (;;) {
      let request: Request;
      let keepAlive: boolean;
      let method: string;
      try {
        const head = await r.until(enc.encode("\r\n\r\n"), MAX_HEAD);
        if (!head) return;
        const lines = dec.decode(head.subarray(0, head.length - 4)).split("\r\n");
        const m = /^([A-Z!#$%&'*+.^_`|~0-9-]+) (\S+) HTTP\/1\.([01])$/.exec(lines[0]);
        if (!m) throw new HttpError(400, "bad request line");
        method = m[1];
        const headers = new Headers();
        for (const line of lines.slice(1)) {
          const i = line.indexOf(":");
          if (i <= 0) throw new HttpError(400, "bad header line");
          headers.append(line.slice(0, i).trim(), line.slice(i + 1).trim());
        }
        const connection = headers.get("connection")?.toLowerCase() ?? "";
        keepAlive =
          m[3] === "1" ? !connection.includes("close") : connection.includes("keep-alive");
        let body: Uint8Array | undefined;
        if (headers.get("transfer-encoding")?.toLowerCase().includes("chunked"))
          body = await readChunked(r);
        else if (headers.has("content-length")) {
          const n = Number(headers.get("content-length"));
          if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, "bad content-length");
          if (n > MAX_REQUEST_BODY) throw new HttpError(413, "request body too large");
          body = await r.exactly(n);
        }
        // The URL names where the guest connected (the name it resolved, or the IP it dialled),
        // never what its Host header or an absolute request target claims: an intercept was
        // chosen by that destination, and its fetcher may route by the URL.
        const target = m[2];
        let path = target.startsWith("/") ? target : "/";
        if (/^https?:\/\//i.test(target)) {
          const t = new URL(target);
          path = t.pathname + t.search;
        }
        const authority = opts.host.includes(":") ? `[${opts.host}]` : opts.host;
        const url = new URL(
          `${opts.scheme}://${authority}${opts.port === defaultPort ? "" : `:${opts.port}`}${path}`,
        );
        for (const h of HOP) headers.delete(h);
        headers.delete("host");
        request = new Request(url, {
          method,
          headers,
          body:
            method === "GET" || method === "HEAD"
              ? undefined
              : ((body ?? new Uint8Array(0)) as Uint8Array<ArrayBuffer>),
        });
      } catch (e) {
        const status = e instanceof HttpError ? e.status : 400;
        await writeResponse(w, new Response((e as Error).message, { status }), "GET", false);
        return;
      }
      let response: Response;
      try {
        response = await handle(request);
      } catch (e) {
        response = new Response(`the intercept failed: ${(e as Error)?.message ?? e}`, {
          status: 502,
        });
      }
      await writeResponse(w, response, method, keepAlive);
      if (!keepAlive) return;
    }
  } finally {
    r.cancel();
    await w.close().catch(() => {});
  }
}

async function writeResponse(
  w: WritableStreamDefaultWriter<Uint8Array>,
  res: Response,
  method: string,
  keepAlive: boolean,
): Promise<void> {
  const noBody = method === "HEAD" || NO_BODY_STATUS.has(res.status) || res.status < 200;
  const length = res.headers.get("content-length");
  const chunked = !noBody && length === null;
  let head = `HTTP/1.1 ${res.status} ${res.statusText || "OK"}\r\n`;
  for (const [k, v] of res.headers) if (!HOP.has(k)) head += `${k}: ${v}\r\n`;
  if (!noBody && length !== null) head += `content-length: ${length}\r\n`;
  else if (method === "HEAD" && length !== null) head += `content-length: ${length}\r\n`;
  if (chunked) head += "transfer-encoding: chunked\r\n";
  head += `connection: ${keepAlive ? "keep-alive" : "close"}\r\n\r\n`;
  await w.write(enc.encode(head));
  if (noBody || !res.body) {
    if (chunked) await w.write(enc.encode("0\r\n\r\n"));
    await res.body?.cancel().catch(() => {});
    return;
  }
  const body = res.body.getReader();
  try {
    for (;;) {
      const { value: chunk, done } = await body.read();
      if (done) break;
      if (!chunk.length) continue;
      if (chunked) await w.write(enc.encode(`${chunk.length.toString(16)}\r\n`));
      await w.write(chunk);
      if (chunked) await w.write(CRLF);
    }
  } catch (e) {
    // the guest left, or the body failed: stop reading it either way
    void body.cancel(e).catch(() => {});
    throw e;
  }
  if (chunked) await w.write(enc.encode("0\r\n\r\n"));
}

export { Reader as ByteReader };
