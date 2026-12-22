/**
 * The values of a body's stream as workerd takes them (statewalker/cellb.dev#589). A stream Worker
 * code gives as a body (or the stream of an iterable body) may hold any value, which the host's
 * Body refuses unless it is a Uint8Array. workerd reads it two ways:
 *
 * - its Body methods (`text()`, `arrayBuffer()`, ...) read an ArrayBuffer or any view of one as
 *   its bytes, and fail on anything else, a string too, with `This ReadableStream did not return
 *   bytes.`, cancelling the stream (api/streams/standard.c++'s `AllReader`);
 * - sending it (a Fetcher's request or answer, the Cache API's `put()`, the wire) pumps it through
 *   draining reads (api/streams/queue.c++'s `drainingRead`): a string is sent as its UTF-8 (as a
 *   USVString), and a value that is no bytes nor text fails the pump (`Draining read encountered
 *   a value that cannot be converted to bytes`) when the stream held it already, and is skipped
 *   when it came while the pump waited for it.
 *
 * The streams Worker code gave are marked (`markWorkerStream`): only theirs need this; the bodies
 * CellB and the host make hold bytes.
 */

const workerStreams = new WeakSet<ReadableStream>();

/** Marks `stream` as one Worker code gave as a body, whose values may be anything. */
export function markWorkerStream<S extends ReadableStream | null | undefined>(stream: S): S {
  if (stream) workerStreams.add(stream);
  return stream;
}

/**
 * A Worker stream (`markWorkerStream`) a copy of a request takes as its body: `stream`'s values
 * handed on as they are, through a stream of the copy's own. The host's copy pipes them into one
 * of its own, which in a browser takes bytes alone (`TypeError: network error` for a DataView).
 */
export function handedOn(stream: ReadableStream): ReadableStream {
  const { readable, writable } = new TransformStream();
  stream.pipeTo(writable).catch(() => {});
  return markWorkerStream(readable);
}

/** Whether `stream` is one Worker code gave as a body (`markWorkerStream`). */
export const isWorkerStream = (stream: ReadableStream | null | undefined): boolean =>
  !!stream && workerStreams.has(stream);

const isArrayBuffer = (v: unknown): v is ArrayBuffer =>
  Object.prototype.toString.call(v) === "[object ArrayBuffer]";

/** A value's bytes if it is an ArrayBuffer or a view of one (workerd's `JsBufferSource`). */
function bufferBytes(v: unknown): Uint8Array | undefined {
  if (ArrayBuffer.isView(v)) {
    const bytes =
      v instanceof Uint8Array ? v : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    // A view of a SharedArrayBuffer, copied: the host's decoders refuse one.
    return isArrayBuffer(bytes.buffer) ? bytes : bytes.slice();
  }
  if (isArrayBuffer(v)) return new Uint8Array(v);
  return undefined;
}

/** The error workerd's Body methods fail with on a value that is no bytes. */
export const notBytes = (): TypeError => new TypeError("This ReadableStream did not return bytes.");

/** A value of a body's stream as workerd's Body methods read it: its bytes, else `notBytes()`. */
export function readBytes(v: unknown): Uint8Array {
  const bytes = bufferBytes(v);
  if (!bytes) throw notBytes();
  return bytes;
}

const encoder = new TextEncoder();

/** A value as workerd's draining read sends it (`valueToBytes`): bytes, a string's UTF-8, or none. */
function sentBytes(v: unknown): Uint8Array | undefined {
  if (typeof v === "string") return encoder.encode(v);
  return bufferBytes(v);
}

const NOW: unique symbol = Symbol("now") as never;

/** `p`'s result if it is settled already (a stream's read of a value it holds), else `NOW`. */
const ifSettled = <T>(p: Promise<T>): Promise<T | typeof NOW> =>
  Promise.race<T | typeof NOW>([p, NOW]);

/** The most bytes one draining read of `sentBody` collects before it hands them on. */
const DRAIN_LIMIT = 64 * 1024;

/**
 * `stream` as workerd sends it: its values as bytes (`sentBytes`), read in draining reads. A value
 * that is no bytes nor text fails the body if `stream` held it when a read began (the reader is
 * cancelled with the error): with `onFailure` "error" the copy errors with it (an answer, the
 * Cache API), with "end" it ends there (a request's body, which the far side reads to its end, the
 * values drained with it unsent); one that came while a read waited is skipped. A byte stream of
 * copies (enqueueing into one detaches a buffer).
 */
export function sentBody(
  stream: ReadableStream,
  onFailure: "error" | "end",
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  // Taken by `sentDrains`: the copy gives nothing more.
  let taken = false;
  // A read that was waiting when the last drain ended: the next one starts with it.
  let waiting: Promise<ReadableStreamReadResult<unknown>> | undefined;
  /** One draining read: the values `stream` holds (and one it waited for), or its failure. */
  async function drain(): Promise<{ chunks: Uint8Array[]; done: boolean; failed?: TypeError }> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (waiting) {
      // A value that came while the pump waited: sent if it can be, else skipped.
      const r = await waiting;
      waiting = undefined;
      if (r.done) return { chunks, done: true };
      const bytes = sentBytes(r.value);
      if (bytes) chunks.push(bytes);
    }
    for (;;) {
      const next = reader.read();
      const r = await ifSettled(next);
      if (r === NOW) {
        waiting = next;
        return { chunks, done: false };
      }
      if (r.done) return { chunks, done: true };
      const bytes = sentBytes(r.value);
      if (!bytes)
        return {
          chunks,
          done: true,
          failed: new TypeError(
            "Draining read encountered a value that cannot be converted to bytes",
          ),
        };
      chunks.push(bytes);
      size += bytes.byteLength;
      // A source that enqueues on every pull settles each read at once: one drain stops after a
      // bound, or an endless body would be held whole before its reader takes any of it.
      if (size >= DRAIN_LIMIT) return { chunks, done: false };
    }
  }
  const out = new ReadableStream({
    type: "bytes",
    async pull(c) {
      if (taken) return;
      // Until it gives bytes or ends: a pull that gives nothing is not called again.
      for (;;) {
        let drained: Awaited<ReturnType<typeof drain>>;
        try {
          drained = await drain();
        } catch (e) {
          c.error(e);
          return;
        }
        const { chunks, done, failed } = drained;
        if (failed) {
          void reader.cancel(failed).catch(() => {});
          if (onFailure === "error") c.error(failed);
          else {
            c.close();
            c.byobRequest?.respond(0);
          }
          return;
        }
        let gave = false;
        for (const bytes of chunks)
          if (bytes.byteLength) {
            c.enqueue(bytes.slice());
            gave = true;
          }
        if (done) {
          c.close();
          c.byobRequest?.respond(0);
          return;
        }
        if (gave) return;
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  }) as ReadableStream<Uint8Array>;
  drainSources.set(out, async function* () {
    taken = true;
    for (;;) {
      const { chunks, done, failed } = await drain();
      if (failed) {
        void reader.cancel(failed).catch(() => {});
        if (onFailure === "error") throw failed;
        return;
      }
      if (chunks.length) yield chunks;
      if (done) return;
    }
  });
  return out;
}

/** The draining reads of a `sentBody` copy nothing has read yet (`sentDrains`). */
const drainSources = new WeakMap<ReadableStream, () => AsyncGenerator<Uint8Array[]>>();

/**
 * The draining reads of `body`, a `sentBody` copy nothing has read yet, as workerd's pump writes
 * them: each one write of its values' bytes, an empty value's too (a byte stream takes no empty
 * chunk, so the copy itself drops it, and one drain may give several chunks). Taking them takes
 * the body: the copy gives nothing more. Undefined for any other body.
 */
export function sentDrains(body: ReadableStream): AsyncGenerator<Uint8Array[]> | undefined {
  const source = drainSources.get(body);
  if (!source || body.locked) return undefined;
  drainSources.delete(body);
  return source();
}
