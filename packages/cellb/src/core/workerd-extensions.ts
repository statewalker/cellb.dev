/**
 * workerd's own globals, which Workers and workerd's tests use, installed in the realm that runs a
 * project when it lacks them (statewalker/cellb.dev#282):
 *
 * - `IdentityTransformStream`: a byte pass-through TransformStream.
 * - `FixedLengthStream(length)`: the same, failing with a TypeError unless exactly `length` bytes
 *   pass through.
 * - `crypto.DigestStream(algorithm)`: a WritableStream whose `digest` resolves to the digest of
 *   the bytes written (the SHA family; workerd's MD5 is not in WebCrypto).
 * - `Cloudflare.compatibilityFlags`: the compatibility flags of the projects in this realm, true
 *   for each one a project enabled (`enableCompatibilityFlags`); unknown names are undefined.
 *   The realm is shared, so projects running in one realm see the union of their flags.
 * - `RpcStub`, `RpcPromise`, `RpcProperty`, `ServiceStub` (rpc-stub.ts).
 */
import { noteBodyLength } from "../ws/body-length.js";
import { RpcPromise, RpcProperty, RpcStub, ServiceStub } from "./rpc-stub.js";

const g = globalThis as Record<string, unknown>;

if (typeof g.IdentityTransformStream === "undefined")
  g.IdentityTransformStream = class IdentityTransformStream extends (
    TransformStream<Uint8Array, Uint8Array>
  ) {};

if (typeof g.FixedLengthStream === "undefined")
  g.FixedLengthStream = class FixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
    constructor(expectedLength: number | bigint) {
      const expected = Number(expectedLength);
      if (!Number.isSafeInteger(expected) || expected < 0)
        throw new TypeError("FixedLengthStream requires a non-negative integer length");
      let seen = 0;
      super({
        transform(chunk, controller) {
          seen += chunk.byteLength;
          if (seen > expected)
            throw new TypeError("Attempt to write too many bytes through a FixedLengthStream.");
          controller.enqueue(chunk);
        },
        flush() {
          if (seen < expected)
            throw new TypeError("FixedLengthStream did not see all expected bytes before close().");
        },
      });
      // Its length is known: a server frames a body of it with Content-Length (body-length.ts).
      noteBodyLength(this.readable, expected);
    }
  };

const webCrypto = g.crypto as (Crypto & { DigestStream?: unknown }) | undefined;
if (webCrypto && typeof webCrypto.DigestStream === "undefined") {
  class DigestStream extends WritableStream<ArrayBufferView | ArrayBuffer> {
    readonly digest: Promise<ArrayBuffer>;
    constructor(algorithm: string | { name: string }) {
      const name = typeof algorithm === "string" ? algorithm : algorithm.name;
      const chunks: Uint8Array[] = [];
      let done!: (v: ArrayBuffer) => void;
      let fail!: (e: unknown) => void;
      const digest = new Promise<ArrayBuffer>((resolve, reject) => {
        done = resolve;
        fail = reject;
      });
      super({
        write(chunk) {
          const view = ArrayBuffer.isView(chunk)
            ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : new Uint8Array(chunk);
          chunks.push(view.slice());
        },
        async close() {
          const all = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
          let at = 0;
          for (const c of chunks) {
            all.set(c, at);
            at += c.byteLength;
          }
          try {
            done(await webCrypto!.subtle.digest(name, all));
          } catch (e) {
            fail(e);
            throw e;
          }
        },
        abort(reason) {
          fail(reason);
        },
      });
      this.digest = digest;
      digest.catch(() => {});
    }
  }
  try {
    Object.defineProperty(webCrypto, "DigestStream", {
      value: DigestStream,
      configurable: true,
      writable: true,
    });
  } catch {
    // a frozen crypto object: leave it as it is
  }
}

const flags = new Set<string>();
if (typeof g.Cloudflare === "undefined")
  g.Cloudflare = {
    compatibilityFlags: new Proxy({} as Record<string, boolean | undefined>, {
      get: (_t, name) => (typeof name === "string" && flags.has(name) ? true : undefined),
      has: (_t, name) => typeof name === "string" && flags.has(name),
      ownKeys: () => [...flags],
      getOwnPropertyDescriptor: (_t, name) =>
        typeof name === "string" && flags.has(name)
          ? { value: true, enumerable: true, configurable: true }
          : undefined,
    }),
  };

/** Records a project's compatibility flags in this realm's `Cloudflare.compatibilityFlags`. */
export function enableCompatibilityFlags(names: Iterable<string>): void {
  for (const n of names) flags.add(n);
}

for (const [name, value] of Object.entries({ RpcStub, RpcPromise, RpcProperty, ServiceStub }))
  if (typeof g[name] === "undefined") g[name] = value;
