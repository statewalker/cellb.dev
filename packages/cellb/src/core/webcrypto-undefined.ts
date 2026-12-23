/**
 * WebCrypto algorithms whose optional members are `undefined` (statewalker/cellb.dev#655).
 *
 * WebIDL takes a dictionary member given as `undefined` as absent, and workerd and Node.js do.
 * Chromium's WebCrypto refuses it: `encrypt({ name: "AES-GCM", iv, additionalData: undefined }, …)`
 * rejects with "additionalData: Not a BufferSource", as do `tagLength`, RSA-OAEP's `label` and
 * HMAC's `length`. So in a browser the realm's `SubtleCrypto` gets each algorithm without them.
 */

/** Where each method of `SubtleCrypto` takes an algorithm that may have optional members. */
const ALGORITHM_ARGUMENTS = {
  encrypt: [0],
  decrypt: [0],
  sign: [0],
  verify: [0],
  generateKey: [0],
  importKey: [2],
  deriveBits: [0],
  deriveKey: [0, 2],
  wrapKey: [3],
  unwrapKey: [3, 4],
} as const;

/** `algorithm` without its `undefined` members: itself when it has none, never changed. */
function withoutUndefined(algorithm: unknown): unknown {
  if (typeof algorithm !== "object" || algorithm === null) return algorithm;
  const kept: Record<string, unknown> = {};
  let dropped = false;
  // Inherited members count, as they do for a WebIDL dictionary.
  for (const name in algorithm) {
    const value = (algorithm as Record<string, unknown>)[name];
    if (value === undefined) dropped = true;
    else kept[name] = value;
  }
  return dropped ? kept : algorithm;
}

/** Makes the methods of `prototype` (`SubtleCrypto.prototype`) take `undefined` members as absent. */
export function acceptUndefinedMembers(prototype: object): void {
  const methods = prototype as Record<string, unknown>;
  for (const [name, positions] of Object.entries(ALGORITHM_ARGUMENTS)) {
    const native = methods[name];
    if (typeof native !== "function") continue;
    const method = {
      [name](this: unknown, ...args: unknown[]): unknown {
        for (const at of positions) if (at < args.length) args[at] = withoutUndefined(args[at]);
        return Reflect.apply(native, this, args);
      },
    }[name];
    Object.defineProperty(method, "length", { value: native.length, configurable: true });
    methods[name] = method;
  }
}
