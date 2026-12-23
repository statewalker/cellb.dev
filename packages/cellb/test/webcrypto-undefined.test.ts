import { describe, expect, it } from "vitest";
import { acceptUndefinedMembers } from "../src/core/webcrypto-undefined.js";

/** A `SubtleCrypto` that answers with what each method was given. */
function recorder() {
  class Subtle {
    encrypt(...args: unknown[]) {
      return { self: this, args };
    }
    deriveKey(...args: unknown[]) {
      return { self: this, args };
    }
    unwrapKey(...args: unknown[]) {
      return { self: this, args };
    }
    digest(...args: unknown[]) {
      return { self: this, args };
    }
  }
  Object.defineProperty(Subtle.prototype.encrypt, "length", { value: 3 });
  const { digest } = Subtle.prototype;
  acceptUndefinedMembers(Subtle.prototype);
  return { subtle: new Subtle(), digest };
}

describe("WebCrypto algorithms with `undefined` members (statewalker/cellb.dev#655)", () => {
  it("drops them from a copy, and leaves the caller's object alone", () => {
    const { subtle } = recorder();
    const algorithm = { name: "AES-GCM", tagLength: 96, additionalData: undefined };
    const { self, args } = subtle.encrypt(algorithm, "key", "data");
    expect(self).toBe(subtle);
    expect(args[0]).not.toHaveProperty("additionalData");
    expect(args).toEqual([{ name: "AES-GCM", tagLength: 96 }, "key", "data"]);
    expect(algorithm).toHaveProperty("additionalData", undefined);
  });

  it("passes on everything else as given: `null`, names, whole algorithms", () => {
    const { subtle } = recorder();
    const whole = { name: "AES-GCM", additionalData: null };
    expect(subtle.encrypt(whole, "key", "data").args[0]).toBe(whole);
    expect(subtle.encrypt("AES-GCM", "key", "data").args[0]).toBe("AES-GCM");
    expect(subtle.encrypt(undefined, "key", "data").args[0]).toBe(undefined);
  });

  it("keeps an algorithm's inherited members", () => {
    const { subtle } = recorder();
    const algorithm = Object.assign(Object.create({ name: "AES-GCM" }), { tagLength: undefined });
    expect(subtle.encrypt(algorithm, "key", "data").args[0]).toEqual({ name: "AES-GCM" });
  });

  it("covers both algorithms of deriveKey and unwrapKey, and no other argument", () => {
    const { subtle } = recorder();
    const a = { name: "A", length: undefined };
    const derived = subtle.deriveKey(a, a, a, true, []).args;
    expect(Object.keys(derived[0] as object)).toEqual(["name"]);
    expect(derived[1]).toBe(a);
    expect(Object.keys(derived[2] as object)).toEqual(["name"]);
    const unwrapped = subtle.unwrapKey("raw", a, a, a, a, true, []).args;
    expect(unwrapped.map((arg) => arg === a)).toEqual([
      false,
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  it("keeps each method's name, length and argument count, and the methods it needn't wrap", () => {
    const { subtle, digest } = recorder();
    expect(subtle.encrypt.name).toBe("encrypt");
    expect(subtle.encrypt.length).toBe(3);
    expect(subtle.encrypt("x").args).toHaveLength(1);
    expect(subtle.digest).toBe(digest);
  });
});
