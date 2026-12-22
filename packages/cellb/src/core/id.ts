import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { resourceType } from "./resource-type.js";

/** 64-hex-char object id. idFromName is SYNCHRONOUS (as on CF), hence noble instead of crypto.subtle. */
export class DurableObjectId {
  readonly #hex: string;
  /** None: cellb has no jurisdictions (namespace.ts refuses them). */
  declare readonly jurisdiction?: string;
  declare readonly name?: string;
  constructor(hex: string, name?: string) {
    if (!/^[0-9a-f]{64}$/.test(hex))
      throw new TypeError("Invalid Durable Object ID: must be 64 hex digits");
    this.#hex = hex;
    // Own, enumerable and read-only, `jurisdiction` first, as workerd's (api/actor.h).
    Object.defineProperty(this, "jurisdiction", {
      value: undefined,
      enumerable: true,
      configurable: true,
    });
    Object.defineProperty(this, "name", { value: name, enumerable: true, configurable: true });
  }
  toString(): string {
    return this.#hex;
  }
  equals(other: DurableObjectId): boolean {
    return other.toString() === this.#hex;
  }
}
// Worker code reads it as workerd's `DurableObjectId` (api/actor.h).
resourceType(DurableObjectId, "DurableObjectId");

/**
 * Ids as celld derives them (engine_api.rs), so one name reaches the same object id on
 * celld and on cellb: namespace key `cells:v1:<len(script)>:<script>:<class>`;
 * key = SHA-256(namespace key); id = HMAC(key, name)[0..16] ‖ HMAC(key, first half)[0..16].
 * The second half authenticates the first, so idFromString() rejects ids of other namespaces.
 */
export function namespaceKey(
  scriptName: string,
  className: string,
  format: "celld" | "workerd" = "celld",
): string {
  // workerd's `uniqueKey` of a wrangler.json class (cli/wrangler.rs): the same derivation over it
  // gives workerd's ids (ActorIdFactoryImpl).
  if (format === "workerd") return `${scriptName}-${className}`;
  return `cells:v1:${scriptName.length}:${scriptName}:${className}`;
}

const keys = new Map<string, Uint8Array>();
const keyOf = (ns: string) => {
  let k = keys.get(ns);
  if (!k) {
    k = sha256(new TextEncoder().encode(ns));
    keys.set(ns, k);
  }
  return k;
};
const half = (key: Uint8Array, data: Uint8Array) => hmac(sha256, key, data).subarray(0, 16);
const withSuffix = (ns: string, first: Uint8Array) => {
  const id = new Uint8Array(32);
  id.set(first, 0);
  id.set(half(keyOf(ns), first), 16);
  return bytesToHex(id);
};

/**
 * Ids derived lately, by namespace and name: two HMAC-SHA-256 per call took a few percent of a
 * Durable Object call's CPU (statewalker/cellb.dev#290). At most IDS, the least recently used
 * dropped first.
 */
const derived = new Map<string, string>();
const IDS = 4096;
const derive = (ns: string, name: string) => {
  const k = `${ns}\u0000${name}`;
  let hex = derived.get(k);
  if (hex !== undefined) derived.delete(k);
  else {
    hex = withSuffix(ns, half(keyOf(ns), new TextEncoder().encode(name)));
    if (derived.size >= IDS) derived.delete(derived.keys().next().value as string);
  }
  derived.set(k, hex);
  return hex;
};

export function idFromName(ns: string, name: string): DurableObjectId {
  const hex = derive(ns, name);
  // ctx.id.name holds names up to 1024 UTF-8 bytes, as on Cloudflare and celld.
  return new DurableObjectId(
    hex,
    new TextEncoder().encode(name).byteLength <= 1024 ? name : undefined,
  );
}

export function newUniqueId(ns: string): DurableObjectId {
  const first = new Uint8Array(16);
  crypto.getRandomValues(first);
  return new DurableObjectId(withSuffix(ns, first));
}

/** idFromString(): 64 hex digits whose second half authenticates the first for `ns`. */
export function validateId(ns: string, hex: string): DurableObjectId {
  const id = new DurableObjectId(hex);
  if (withSuffix(ns, hexToBytes(hex.slice(0, 32))) !== hex)
    throw new TypeError("Durable Object ID is not valid for this namespace.");
  return id;
}
