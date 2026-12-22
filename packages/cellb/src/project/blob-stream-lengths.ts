/**
 * Every Blob's stream knows its length, as workerd's does (`Blob::stream()` reads a memory
 * source, whose `tryGetLength` is the Blob's size): a body made of `blob.stream()` crosses a
 * Fetcher with its `content-length`, not chunked (statewalker/cellb.dev#604). The realm's
 * `Blob.prototype.stream` is wrapped once, for every realm that runs Worker code (each host
 * entry imports this module through workers-globals-module.ts): the stream it returns is the
 * host's own, its length noted in body-length.ts's registry, so a Blob of any origin (Worker
 * code's `new Blob()`, a `File`, a slice, one a body read, a FormData's entry) keeps the realm's
 * class, `instanceof Blob` holding for all of them.
 */
import { noteBodyLength } from "../ws/body-length.js";

const WRAPPED = Symbol.for("cellb.blobStreamLengths");

type Streams = { stream(this: Blob): ReadableStream };

const proto =
  typeof Blob === "function" ? (Blob.prototype as unknown as Record<PropertyKey, unknown>) : null;
const own = proto ? Object.getOwnPropertyDescriptor(proto, "stream") : undefined;
if (proto && own && typeof own.value === "function" && !(own.value as never)[WRAPPED]) {
  const stream = own.value as Streams["stream"];
  // A method's own name and length ("stream", 0), as the host's.
  const wrapped: Streams = {
    stream() {
      const out = stream.call(this);
      noteBodyLength(out, this.size);
      return out;
    },
  };
  Object.defineProperty(wrapped.stream, WRAPPED, { value: true });
  Object.defineProperty(proto, "stream", { ...own, value: wrapped.stream });
}
