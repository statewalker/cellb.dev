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
    error: unknown;
    suppressed: unknown;
    constructor(error: unknown, suppressed: unknown, message?: string) {
      super(message === undefined ? undefined : String(message));
      this.error = error;
      this.suppressed = suppressed;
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
