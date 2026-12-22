/**
 * `SuppressedError` (ES2026 explicit resource management, which workerd has) where the engine
 * lacks it: Node 22, and browsers before it. Bundles lower `using` to esbuild's helper, which
 * throws this global's errors when it exists, so a disposer's error that suppresses another is
 * the `SuppressedError` Worker code checks for (`e instanceof SuppressedError`). An engine that
 * has it keeps its own.
 */
const realm = globalThis as { SuppressedError?: unknown };
if (typeof realm.SuppressedError !== "function") {
  class SuppressedError extends Error {
    declare error: unknown;
    declare suppressed: unknown;
    constructor(error: unknown, suppressed: unknown, message?: string) {
      super(message === undefined ? undefined : String(message));
      // Own, non-enumerable (the specification's CreateNonEnumerableDataPropertyOrThrow): JSON
      // and V8's serialization of a plain object leave them out, as workerd's.
      const own = { writable: true, enumerable: false, configurable: true };
      Object.defineProperty(this, "error", { ...own, value: error });
      Object.defineProperty(this, "suppressed", { ...own, value: suppressed });
    }
  }
  Object.defineProperty(SuppressedError.prototype, "name", {
    value: "SuppressedError",
    writable: true,
    configurable: true,
  });
  Object.defineProperty(realm, "SuppressedError", {
    value: SuppressedError,
    writable: true,
    configurable: true,
  });
}
