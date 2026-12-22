/**
 * Bodies, as workerd's `Response::send` and `makeHttpResponse` encode and decode them: the codings
 * of a `Content-Encoding` workerd knows (exactly `gzip`, or `br` under `brotli_content_encoding`,
 * which CellB always follows). The Cache API (bindings/cache.ts), `cellb serve`'s answers
 * (peer/workerd-http.ts) and a Fetcher's answers (ws/workers-fetch.ts) go through them.
 */

type Codec = { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
type NodeBuiltins = {
  zlib: {
    constants: Record<string, number>;
    createBrotliCompress(opts: object): unknown;
    createBrotliDecompress(): unknown;
  };
  toWeb(stream: unknown): Codec;
};

/** Node's zlib and its streams as web streams, where there is a Node. */
const nodeBuiltins = ((): NodeBuiltins | undefined => {
  const get = (globalThis as { process?: { getBuiltinModule?(id: string): unknown } }).process
    ?.getBuiltinModule;
  if (typeof get !== "function") return undefined;
  try {
    const zlib = get("node:zlib") as NodeBuiltins["zlib"] | undefined;
    const stream = get("node:stream") as { Duplex?: { toWeb(s: unknown): Codec } } | undefined;
    const Duplex = stream?.Duplex;
    return zlib && Duplex ? { zlib, toWeb: (s) => Duplex.toWeb(s) } : undefined;
  } catch {
    return undefined;
  }
})();

/** A web codec, if this host has one for `format`. */
function webCodec(
  Codec: typeof CompressionStream | typeof DecompressionStream | undefined,
  format: string,
): Codec | undefined {
  try {
    return Codec ? (new Codec(format as CompressionFormat) as Codec) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The compressor workerd sends a body through: gzip at zlib's default level, Brotli at kj's
 * (quality 5, a 2^19 window). None where the host has no Brotli (a browser): the body is kept as
 * it is.
 */
function compressor(encoding: "gzip" | "br"): Codec | undefined {
  if (encoding === "gzip") return new CompressionStream("gzip") as unknown as Codec;
  const node = nodeBuiltins;
  if (node) {
    const { BROTLI_PARAM_QUALITY, BROTLI_PARAM_LGWIN } = node.zlib.constants;
    return node.toWeb(
      node.zlib.createBrotliCompress({
        params: { [BROTLI_PARAM_QUALITY as number]: 5, [BROTLI_PARAM_LGWIN as number]: 19 },
      }),
    );
  }
  return webCodec(globalThis.CompressionStream, "brotli");
}

function decompressor(encoding: "gzip" | "br"): Codec | undefined {
  if (encoding === "gzip") return new DecompressionStream("gzip") as unknown as Codec;
  const node = nodeBuiltins;
  if (node) return node.toWeb(node.zlib.createBrotliDecompress());
  return webCodec(globalThis.DecompressionStream, "brotli");
}

/** The bytes of a chunk a body's stream gave. */
export function bytesOf(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk))
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  throw new TypeError("This ReadableStream did not return bytes.");
}

async function* chunksOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) return;
      yield r.value;
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * `source` compressed as workerd compresses a body: nothing for a body without bytes (workerd
 * writes none), else the stream of the compressor. `cellb serve` sends answers through it too.
 */
export async function* encoded(
  source: AsyncIterator<Uint8Array>,
  encoding: "gzip" | "br",
): AsyncGenerator<Uint8Array> {
  let first: Uint8Array | undefined;
  while (first === undefined) {
    const r = await source.next();
    if (r.done) return;
    if (r.value.length) first = r.value;
  }
  const codec = compressor(encoding);
  const head = first;
  if (!codec) {
    yield head;
    for (let r = await source.next(); !r.done; r = await source.next()) yield r.value;
    return;
  }
  let started = false;
  const input = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (!started) {
        started = true;
        ctl.enqueue(head);
        return;
      }
      const r = await source.next();
      if (r.done) ctl.close();
      else ctl.enqueue(r.value);
    },
    async cancel() {
      await source.return?.(undefined);
    },
  });
  yield* chunksOf(input.pipeThrough(codec));
}

/**
 * `body` compressed as workerd sends a body in `encoding` (`encoded`), as a stream: cancelling it
 * cancels the body, and a chunk that is not bytes fails it.
 */
export function encodedStream(
  body: ReadableStream,
  encoding: "gzip" | "br",
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const out = encoded(
    {
      async next() {
        const r = await reader.read();
        return r.done ? { done: true, value: undefined } : { done: false, value: bytesOf(r.value) };
      },
      async return() {
        await reader.cancel().catch(() => {});
        return { done: true, value: undefined };
      },
    },
    encoding,
  );
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      const r = await out.next();
      if (r.done) ctl.close();
      else ctl.enqueue(r.value);
    },
    cancel(reason) {
      void reader.cancel(reason).catch(() => {});
      void out.return(undefined).catch(() => {});
    },
  });
}

/** workerd's errors of a body that does not decompress. */
function decodeError(encoding: "gzip" | "br", e: unknown): TypeError {
  const name = encoding === "gzip" ? "Gzip" : "Brotli";
  const err = e as { code?: unknown; message?: unknown } | undefined;
  // Node's zlib ends a truncated stream with Z_BUF_ERROR, a browser says it was truncated.
  const premature =
    err?.code === "Z_BUF_ERROR" ||
    /truncated/i.test(typeof err?.message === "string" ? err.message : "");
  return new TypeError(
    premature ? `${name} compressed stream ended prematurely.` : `${name} decompression failed.`,
  );
}

/** `body` decompressed as it is read, as workerd reads a body with that `Content-Encoding`. */
export function decoded(
  body: ReadableStream<Uint8Array>,
  encoding: "gzip" | "br",
): ReadableStream<Uint8Array> {
  const codec = decompressor(encoding);
  if (!codec) return body;
  const reader = body.pipeThrough(codec).getReader();
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      try {
        const r = await reader.read();
        if (r.done) ctl.close();
        else ctl.enqueue(r.value);
      } catch (e) {
        ctl.error(decodeError(encoding, e));
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/** The coding workerd applies to a body whose `Content-Encoding` is `value`, if any. */
export function bodyCodingOf(value: string | null | undefined): "gzip" | "br" | undefined {
  return value === "gzip" || value === "br" ? value : undefined;
}

/**
 * Streams read decoded whose bytes came encoded: the bytes and their coding. A server that sends
 * such a body with that coding sends the bytes as they came (`encodedSourceOf`).
 */
const encodedSources = new WeakMap<
  ReadableStream,
  { bytes: ReadableStream<Uint8Array>; coding: "gzip" | "br" }
>();

/**
 * `bytes`, encoded as `coding` says, read decoded as they are read: workerd's system stream of an
 * answer it received in a coding it knows (`makeHttpResponse`). Nothing is read before the first
 * read, so a server may still send `bytes` themselves (`encodedSourceOf`), as workerd's pump of
 * such a stream into an output of the same coding passes the encoded bytes through. A failure of
 * `bytes` is its own; one of the codec is workerd's (`Gzip decompression failed.`).
 */
export function decodedOnRead(
  bytes: ReadableStream<Uint8Array>,
  coding: "gzip" | "br",
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let failed: { reason: unknown } | undefined;
  let decodes = false;
  const open = (): ReadableStreamDefaultReader<Uint8Array> => {
    const codec = decompressor(coding);
    if (!codec) return bytes.getReader();
    decodes = true;
    const source = bytes.getReader();
    const watched = new ReadableStream<Uint8Array>(
      {
        async pull(ctl) {
          try {
            const r = await source.read();
            if (r.done) ctl.close();
            else ctl.enqueue(r.value);
          } catch (e) {
            failed = { reason: e };
            ctl.error(e);
          }
        },
        cancel: (reason) => source.cancel(reason),
      },
      { highWaterMark: 0 },
    );
    return watched.pipeThrough(codec).getReader();
  };
  const out = new ReadableStream<Uint8Array>(
    {
      async pull(ctl) {
        reader ??= open();
        try {
          const r = await reader.read();
          if (r.done) ctl.close();
          else ctl.enqueue(r.value);
        } catch (e) {
          ctl.error(failed ? failed.reason : decodes ? decodeError(coding, e) : e);
        }
      },
      // (Unread, its bytes may have gone as they came: then they are not this stream's.)
      cancel: (reason) =>
        reader ? reader.cancel(reason) : bytes.locked ? undefined : bytes.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  encodedSources.set(out, { bytes, coding });
  return out;
}

/**
 * The bytes `body` decodes (`decodedOnRead`), as they came, if they came in `coding` and nothing
 * read them yet.
 */
export function encodedSourceOf(
  body: ReadableStream | null | undefined,
  coding: "gzip" | "br",
): ReadableStream<Uint8Array> | undefined {
  const source = body ? encodedSources.get(body) : undefined;
  return source && source.coding === coding && !source.bytes.locked ? source.bytes : undefined;
}
