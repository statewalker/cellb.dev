import type { ValueCodec } from "../ports.js";
import { deserialize, type HostObjects, serialize } from "./serialize.js";

/** Storage values in V8's serialization format — what celld (and workerd) store. */
export const v8Codec: ValueCodec = { encode: serialize, decode: deserialize };

/**
 * V8 serialization with an embedder's own objects (e.g. stored stubs); `enhancedErrors`: the
 * Worker's `enhanced_error_serialization`, by which errors are written (workerd's host objects).
 */
export const v8CodecWith = (host: HostObjects, enhancedErrors = false): ValueCodec => ({
  encode: (v) => serialize(v, host, { enhancedErrors }),
  decode: (b) => deserialize(b, host),
  enhancedErrors,
});
