/**
 * `node:zlib` for browsers (nodejs_compat): zlib, gzip and raw deflate over `pako`, zlib's port to
 * JavaScript, one-shot (`deflateSync`, `inflate`…) and as Node.js streams (`createInflate`…).
 * Errors, `info`, `bytesWritten`, trailing data and gzip members are Node.js's, which code that
 * finds the end of a compressed stream reads (a git pack's entries). A browser has no Brotli or
 * Zstandard to compress and decompress with: those functions throw.
 */
import { Buffer } from "buffer";
import {
  ZStream,
  zlibDeflate,
  zlibDeflateInit2,
  zlibDeflateReset,
  zlibDeflateSetDictionary,
  zlibInflate,
  zlibInflateInit2,
  zlibInflateReset,
  zlibInflateSetDictionary,
} from "pako";
import stream from "readable-stream";
import { constants } from "./zlib-constants.js";

export { constants };

const {
  Z_NO_FLUSH,
  Z_FULL_FLUSH,
  Z_FINISH,
  Z_BLOCK,
  Z_OK,
  Z_STREAM_END,
  Z_NEED_DICT,
  Z_BUF_ERROR,
} = constants;
const Z_DEFLATED = 8;

const names = [
  "Z_OK",
  "Z_STREAM_END",
  "Z_NEED_DICT",
  "Z_ERRNO",
  "Z_STREAM_ERROR",
  "Z_DATA_ERROR",
  "Z_MEM_ERROR",
  "Z_BUF_ERROR",
  "Z_VERSION_ERROR",
] as const;
export const codes: Readonly<Record<string, string | number>> = Object.freeze(
  Object.fromEntries(names.flatMap((n) => [[n, constants[n]] as const, [constants[n], n]])),
);

type Mode = "deflate" | "inflate" | "gzip" | "gunzip" | "deflateRaw" | "inflateRaw" | "unzip";
type Bytes = ArrayBufferView | ArrayBuffer;
export interface ZlibOptions {
  flush?: number;
  finishFlush?: number;
  chunkSize?: number;
  windowBits?: number;
  level?: number;
  memLevel?: number;
  strategy?: number;
  dictionary?: Bytes;
  maxOutputLength?: number;
  info?: boolean;
}

const zlibError = (errno: number, message: string) =>
  Object.assign(new Error(message), { errno, code: codes[errno] });

function bytesOf(data: unknown, name = "buffer"): Uint8Array {
  if (typeof data === "string") return Buffer.from(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw Object.assign(
    new TypeError(
      `The "${name}" argument must be of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer.`,
    ),
    { code: "ERR_INVALID_ARG_TYPE" },
  );
}

/** Option `name` of `opts`, within its bounds. */
function option(
  opts: ZlibOptions,
  name: Exclude<keyof ZlibOptions, "dictionary" | "info">,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = opts[name];
  if (value === undefined || Number.isNaN(value)) return fallback;
  if (typeof value !== "number")
    throw Object.assign(new TypeError(`The "options.${name}" property must be of type number.`), {
      code: "ERR_INVALID_ARG_TYPE",
    });
  if (value < min || value > max)
    throw Object.assign(
      new RangeError(
        `The value of "options.${name}" is out of range. It must be >= ${min} and <= ${max}. Received ${value}`,
      ),
      { code: "ERR_OUT_OF_RANGE" },
    );
  return value;
}

const isGzip = (mode: Mode) => mode === "gunzip" || mode === "unzip";

/** One compression or decompression, fed in pieces. */
class Codec {
  readonly #mode: Mode;
  readonly #compresses: boolean;
  readonly #chunkSize: number;
  readonly #dictionary?: Uint8Array;
  #strm = new ZStream();
  readonly flush: number;
  readonly finishFlush: number;
  /** The compressed stream ended: what follows it is not read. */
  ended = false;
  /** The input consumed so far. */
  bytesWritten = 0;

  constructor(mode: Mode, opts: ZlibOptions) {
    this.#mode = mode;
    this.#compresses = mode === "deflate" || mode === "gzip" || mode === "deflateRaw";
    this.#chunkSize = option(
      opts,
      "chunkSize",
      constants.Z_DEFAULT_CHUNK,
      constants.Z_MIN_CHUNK,
      Number.POSITIVE_INFINITY,
    );
    this.flush = option(opts, "flush", Z_NO_FLUSH, Z_NO_FLUSH, Z_BLOCK);
    this.finishFlush = option(opts, "finishFlush", Z_FINISH, Z_NO_FLUSH, Z_BLOCK);
    if (opts.dictionary !== undefined)
      this.#dictionary = bytesOf(opts.dictionary, "options.dictionary");
    // 0 for decompression: the window size the stream's header names.
    const least = this.#compresses || mode === "inflateRaw" ? constants.Z_MIN_WINDOWBITS : 0;
    let bits = option(
      opts,
      "windowBits",
      constants.Z_DEFAULT_WINDOWBITS,
      least,
      constants.Z_MAX_WINDOWBITS,
    );
    const level = option(opts, "level", constants.Z_DEFAULT_COMPRESSION, -1, 9);
    const memLevel = option(opts, "memLevel", constants.Z_DEFAULT_MEMLEVEL, 1, 9);
    const strategy = option(opts, "strategy", 0, 0, constants.Z_FIXED);
    // zlib makes no raw stream with a 256-byte window (Node.js does the same).
    if (mode === "deflateRaw" && bits === 8) bits = 9;
    if (mode === "gzip" || mode === "gunzip") bits += 16;
    else if (mode === "unzip") bits += 32;
    else if (mode === "deflateRaw" || mode === "inflateRaw") bits = -bits;
    const strm = this.#strm;
    this.#check(
      this.#compresses
        ? zlibDeflateInit2(strm, level, Z_DEFLATED, bits, memLevel, strategy as 0)
        : zlibInflateInit2(strm, bits),
    );
    this.#useDictionary();
  }

  /** A dictionary goes in at the start, but for zlib's own format, which asks for it. */
  #useDictionary() {
    if (!this.#dictionary) return;
    if (this.#compresses) this.#check(zlibDeflateSetDictionary(this.#strm, this.#dictionary));
    else if (this.#mode === "inflateRaw")
      this.#check(zlibInflateSetDictionary(this.#strm, this.#dictionary));
  }

  #check(status: number) {
    if (status !== Z_OK) throw zlibError(status, this.#strm.msg || "Init error");
  }

  reset() {
    this.#check(this.#compresses ? zlibDeflateReset(this.#strm) : zlibInflateReset(this.#strm));
    this.#useDictionary();
    this.ended = false;
    this.bytesWritten = 0;
  }

  /** Feeds `input`; its output goes to `output`, a piece at a time. */
  write(input: Uint8Array, flush: number, output: (piece: Buffer) => void): void {
    const strm = this.#strm;
    strm.input = input;
    strm.next_in = 0;
    strm.avail_in = input.length;
    if (this.ended && !this.#nextMember()) return;
    try {
      for (;;) {
        strm.output = new Uint8Array(this.#chunkSize);
        strm.next_out = 0;
        strm.avail_out = this.#chunkSize;
        let status: number = this.#compresses
          ? zlibDeflate(strm, flush as 0)
          : zlibInflate(strm, flush as 0);
        if (status === Z_NEED_DICT) {
          if (!this.#dictionary) throw zlibError(Z_NEED_DICT, "Missing dictionary");
          if (zlibInflateSetDictionary(strm, this.#dictionary) !== Z_OK)
            throw zlibError(Z_NEED_DICT, "Bad dictionary");
          status = zlibInflate(strm, flush as 0);
        }
        if (strm.next_out) output(Buffer.from(strm.output.buffer, 0, strm.next_out));
        if (status === Z_STREAM_END) {
          this.ended = true;
          if (this.#nextMember()) continue;
          break;
        }
        // Z_BUF_ERROR: nothing more to do with this input, which is no error until the end.
        if (status !== Z_OK && status !== Z_BUF_ERROR)
          throw zlibError(status, strm.msg || "zlib error");
        if (strm.avail_out !== 0) break;
      }
      this.bytesWritten += strm.next_in;
    } finally {
      strm.input = new Uint8Array(0);
    }
  }

  /** A gzip file may hold several members, one after another; zeros after one are padding. */
  #nextMember(): boolean {
    const strm = this.#strm;
    if (!isGzip(this.#mode) || !strm.avail_in || strm.input[strm.next_in] === 0) return false;
    this.#check(zlibInflateReset(strm));
    this.ended = false;
    return true;
  }

  /** Whether the last `write` left input after the end of the compressed stream. */
  get trailing(): boolean {
    return this.ended && this.#strm.avail_in > 0;
  }

  /** The input is over: a compressed stream cut short is an error. */
  finish() {
    if (!this.#compresses && !this.ended && this.finishFlush === Z_FINISH)
      throw zlibError(Z_BUF_ERROR, "unexpected end of file");
  }
}

function runSync(mode: Mode, data: unknown, opts: ZlibOptions = {}) {
  const input = bytesOf(data);
  const max = option(
    opts,
    "maxOutputLength",
    Number.POSITIVE_INFINITY,
    1,
    Number.POSITIVE_INFINITY,
  );
  const engine = new classes[mode](opts);
  const codec = engine[CODEC];
  const pieces: Buffer[] = [];
  let length = 0;
  codec.write(input, codec.finishFlush, (piece) => {
    length += piece.length;
    if (length > max)
      throw Object.assign(new RangeError(`Cannot create a Buffer larger than ${max} bytes`), {
        code: "ERR_BUFFER_TOO_LARGE",
      });
    pieces.push(piece);
  });
  codec.finish();
  const buffer = pieces.length === 1 ? pieces[0] : Buffer.concat(pieces, length);
  return opts.info ? { buffer, engine } : buffer;
}

const CODEC: unique symbol = Symbol("codec");
const FLUSH = Symbol("flush");

/** The streams' base: a Transform whose pieces go through a codec. */
export class ZlibStream extends stream.Transform {
  readonly [CODEC]: Codec;
  constructor(mode: Mode, opts: ZlibOptions = {}) {
    super(opts as object);
    this[CODEC] = new Codec(mode, opts);
  }
  /** The input consumed: for a decompression, up to the end of the compressed stream. */
  get bytesWritten(): number {
    return this[CODEC].bytesWritten;
  }
  override _transform(
    chunk: Uint8Array & { [FLUSH]?: number },
    _encoding: string,
    done: (e?: Error | null) => void,
  ) {
    const codec = this[CODEC];
    try {
      codec.write(bytesOf(chunk), chunk[FLUSH] ?? codec.flush, (piece) => this.push(piece));
    } catch (e) {
      return done(e as Error);
    }
    if (codec.trailing) this.push(null);
    done();
  }
  override _flush(done: (e?: Error | null) => void) {
    const codec = this[CODEC];
    try {
      codec.write(new Uint8Array(0), codec.finishFlush, (piece) => this.push(piece));
      codec.finish();
    } catch (e) {
      return done(e as Error);
    }
    done();
  }
  /** Sends out what the compression holds back (`Z_FULL_FLUSH` unless `kind` says otherwise). */
  flush(kind?: number | (() => void), done?: () => void): void {
    const callback = typeof kind === "function" ? kind : done;
    const flush = typeof kind === "number" ? kind : Z_FULL_FLUSH;
    if (this.writableEnded) {
      if (callback) queueMicrotask(callback);
      return;
    }
    this.write(Object.assign(Buffer.alloc(0), { [FLUSH]: flush }), callback);
  }
  reset(): void {
    this[CODEC].reset();
  }
  close(done?: () => void): void {
    if (done) {
      if (this.destroyed) queueMicrotask(done);
      else this.once("close", done);
    }
    this.destroy();
  }
}

const streamOf = (name: string, mode: Mode): (new (opts?: ZlibOptions) => ZlibStream) => {
  const cls = class extends ZlibStream {
    constructor(opts?: ZlibOptions) {
      super(mode, opts);
    }
  };
  Object.defineProperty(cls, "name", { value: name });
  return cls;
};
export const Deflate = streamOf("Deflate", "deflate");
export const Inflate = streamOf("Inflate", "inflate");
export const Gzip = streamOf("Gzip", "gzip");
export const Gunzip = streamOf("Gunzip", "gunzip");
export const DeflateRaw = streamOf("DeflateRaw", "deflateRaw");
export const InflateRaw = streamOf("InflateRaw", "inflateRaw");
export const Unzip = streamOf("Unzip", "unzip");
const classes = {
  deflate: Deflate,
  inflate: Inflate,
  gzip: Gzip,
  gunzip: Gunzip,
  deflateRaw: DeflateRaw,
  inflateRaw: InflateRaw,
  unzip: Unzip,
};

const createOf = (mode: Mode) => (opts?: ZlibOptions) => new classes[mode](opts);
export const createDeflate = createOf("deflate");
export const createInflate = createOf("inflate");
export const createGzip = createOf("gzip");
export const createGunzip = createOf("gunzip");
export const createDeflateRaw = createOf("deflateRaw");
export const createInflateRaw = createOf("inflateRaw");
export const createUnzip = createOf("unzip");

const syncOf = (mode: Mode) => (data: unknown, opts?: ZlibOptions) => runSync(mode, data, opts);
export const deflateSync = syncOf("deflate");
export const inflateSync = syncOf("inflate");
export const gzipSync = syncOf("gzip");
export const gunzipSync = syncOf("gunzip");
export const deflateRawSync = syncOf("deflateRaw");
export const inflateRawSync = syncOf("inflateRaw");
export const unzipSync = syncOf("unzip");

type Callback = (error: Error | null, result?: ReturnType<typeof runSync>) => void;
const callbackOf =
  (mode: Mode) =>
  (data: unknown, opts: ZlibOptions | Callback | undefined, callback?: Callback): void => {
    const done = typeof opts === "function" ? opts : callback;
    if (typeof done !== "function")
      throw Object.assign(new TypeError('The "callback" argument must be of type function.'), {
        code: "ERR_INVALID_ARG_TYPE",
      });
    const input = bytesOf(data);
    const options = typeof opts === "function" ? {} : opts;
    setTimeout(() => {
      let result: ReturnType<typeof runSync>;
      try {
        result = runSync(mode, input, options);
      } catch (e) {
        return done(e as Error);
      }
      done(null, result);
    });
  };
export const deflate = callbackOf("deflate");
export const inflate = callbackOf("inflate");
export const gzip = callbackOf("gzip");
export const gunzip = callbackOf("gunzip");
export const deflateRaw = callbackOf("deflateRaw");
export const inflateRaw = callbackOf("inflateRaw");
export const unzip = callbackOf("unzip");

const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
export function crc32(data: unknown, value = 0): number {
  let c = ~value;
  for (const byte of bytesOf(data, "data")) c = CRC[(c ^ byte) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

/** A function a browser has nothing to do with (a class to extend too): it throws when called. */
const missing = (name: string) => (): never => {
  throw new Error(`node:zlib.${name} is not available in browsers (nodejs_compat)`);
};
export const BrotliCompress = missing("BrotliCompress");
export const BrotliDecompress = missing("BrotliDecompress");
export const brotliCompress = missing("brotliCompress");
export const brotliCompressSync = missing("brotliCompressSync");
export const brotliDecompress = missing("brotliDecompress");
export const brotliDecompressSync = missing("brotliDecompressSync");
export const createBrotliCompress = missing("createBrotliCompress");
export const createBrotliDecompress = missing("createBrotliDecompress");
export const ZstdCompress = missing("ZstdCompress");
export const ZstdDecompress = missing("ZstdDecompress");
export const zstdCompress = missing("zstdCompress");
export const zstdCompressSync = missing("zstdCompressSync");
export const zstdDecompress = missing("zstdDecompress");
export const zstdDecompressSync = missing("zstdDecompressSync");
export const createZstdCompress = missing("createZstdCompress");
export const createZstdDecompress = missing("createZstdDecompress");

export default {
  constants,
  codes,
  crc32,
  Deflate,
  Inflate,
  Gzip,
  Gunzip,
  DeflateRaw,
  InflateRaw,
  Unzip,
  createDeflate,
  createInflate,
  createGzip,
  createGunzip,
  createDeflateRaw,
  createInflateRaw,
  createUnzip,
  deflate,
  deflateSync,
  inflate,
  inflateSync,
  gzip,
  gzipSync,
  gunzip,
  gunzipSync,
  deflateRaw,
  deflateRawSync,
  inflateRaw,
  inflateRawSync,
  unzip,
  unzipSync,
  BrotliCompress,
  BrotliDecompress,
  brotliCompress,
  brotliCompressSync,
  brotliDecompress,
  brotliDecompressSync,
  createBrotliCompress,
  createBrotliDecompress,
  ZstdCompress,
  ZstdDecompress,
  zstdCompress,
  zstdCompressSync,
  zstdDecompress,
  zstdDecompressSync,
  createZstdCompress,
  createZstdDecompress,
};
