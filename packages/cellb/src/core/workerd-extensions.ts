/**
 * workerd's own globals, which Workers and workerd's tests use, installed in the realm that runs a
 * project when it lacks them (statewalker/cellb.dev#282):
 *
 * - `IdentityTransformStream`: a byte pass-through TransformStream.
 * - `FixedLengthStream(length)`: the same, failing with a TypeError unless exactly `length` bytes
 *   pass through.
 * - `crypto.DigestStream(algorithm)`: a WritableStream whose `digest` resolves to the digest of
 *   the bytes written (the SHA family; workerd's MD5 is not in WebCrypto).
 * - `Cloudflare`: workerd's global of that name, whose `compatibilityFlags` are a project's
 *   compiled flags (`cloudflareGlobal`). Each project's code gets its own (its bundle or site
 *   substitutes it, as `navigator`); the realm's own, which only code outside a project reads, is
 *   the one of the project whose code a host loaded last (`setRealmCloudflare`).
 * - `crypto.subtle`, in a browser: an algorithm's `undefined` members are absent
 *   (webcrypto-undefined.ts).
 * - `RpcStub`, `RpcPromise`, `RpcProperty`, `ServiceStub` (rpc-stub.ts).
 */
import { noteBodyLength } from "../ws/body-length.js";
import { RpcPromise, RpcProperty, RpcStub, ServiceStub } from "./rpc-stub.js";
import { markUnserializable } from "./unserializable.js";
import { acceptUndefinedMembers } from "./webcrypto-undefined.js";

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
// Once per realm, which `DigestStream` marks. Node.js's WebCrypto needs nothing (only the real
// one says `release.name`, not a polyfill); a page served over plain HTTP has no `subtle`.
const isNode = (g.process as { release?: { name?: string } } | undefined)?.release?.name === "node";
if (webCrypto?.subtle && typeof webCrypto.DigestStream === "undefined" && !isNode)
  acceptUndefinedMembers(Object.getPrototypeOf(webCrypto.subtle));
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

/**
 * workerd's `Cloudflare` class (global-scope.h): its one instance is the `Cloudflare` global, and
 * calling it, with `new` or not, throws. With `set_tostring_tag` (on from 2024-09-26) its prototype
 * has workerd's `Symbol.toStringTag`, so `String(Cloudflare)` is `[object Cloudflare]`; without,
 * `[object Object]`. One class each way, so that a project's object follows its own flag.
 */
const cloudflareClasses = new Map<boolean, { prototype: object }>();
function cloudflareClass(toStringTag: boolean): { prototype: object } {
  let Class = cloudflareClasses.get(toStringTag);
  if (!Class) {
    Class = function Cloudflare(): never {
      throw new TypeError("Illegal constructor");
    } as unknown as { prototype: object };
    // Named explicitly: a host that bundles CellB with a minifier renames the function.
    Object.defineProperty(Class, "name", { value: "Cloudflare" });
    if (toStringTag)
      Object.defineProperty(Class.prototype, Symbol.toStringTag, {
        value: "Cloudflare",
        writable: true,
        configurable: true,
      });
    cloudflareClasses.set(toStringTag, Class);
  }
  return Class;
}

/**
 * A `Cloudflare` global as workerd gives a Worker: an instance of workerd's class whose own
 * `compatibilityFlags` (read-only, enumerable, configurable, as workerd's) is `flags`, the Worker's
 * compiled flags (project/compatibility-flags.ts, `compatibilityFlagsObject`). Extensible, as
 * workerd's: one per Worker, so what one adds to it no other sees. It does not serialize, as
 * workerd's jsg resource: a Worker's structuredClone() of it throws a DataCloneError.
 */
export function cloudflareGlobal(
  flags: Readonly<Record<string, boolean>>,
  options: { toStringTag?: boolean } = {},
): object {
  const cloudflare = Object.create(cloudflareClass(options.toStringTag ?? true).prototype);
  Object.defineProperty(cloudflare, "compatibilityFlags", {
    value: flags,
    enumerable: true,
    configurable: true,
  });
  return markUnserializable(cloudflare, "Cloudflare");
}

// The realm's own, until a host loads a project: one with no flags. A realm that has a
// `Cloudflare` of its own (CellB running inside workerd) keeps it.
const ownsCloudflare = typeof g.Cloudflare === "undefined";
if (ownsCloudflare) g.Cloudflare = cloudflareGlobal(Object.freeze(Object.create(null)));

/**
 * Makes `cloudflare` the realm's `globalThis.Cloudflare` (a host, as it loads a project's code),
 * a writable data property as on workerd. Code reading it by its name gets its project's own
 * anyway; this is what code outside any project's bundle or site reads.
 */
export function setRealmCloudflare(cloudflare: object): void {
  if (ownsCloudflare) g.Cloudflare = cloudflare;
}

for (const [name, value] of Object.entries({ RpcStub, RpcPromise, RpcProperty, ServiceStub }))
  if (typeof g[name] === "undefined") g[name] = value;
