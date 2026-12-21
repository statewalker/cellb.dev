/**
 * Stand-ins for workerd's internal modules imported by its TypeScript binding
 * clients (workerd src/cloudflare/internal/*-api.ts):
 *  - "cloudflare-internal:wrapped-binding": base class of wrapped bindings;
 *  - "cloudflare-internal:tracing-helpers": spans (no-op here).
 */
export class WrappedBinding {
  // biome-ignore lint/complexity/noUselessConstructor: mirrors workerd's signature
  constructor(_inner?: object) {}
}
// Named explicitly, as a host's minifier renames classes (test/p274-minified-names).
Object.defineProperty(WrappedBinding, "name", { value: "WrappedBinding" });
// A JSG resource type (api/wrapped-binding.h): its instances, and its JS subclasses', read as
// `[object WrappedBinding]`.
Object.defineProperty(WrappedBinding.prototype, Symbol.toStringTag, {
  value: "WrappedBinding",
  configurable: true,
});
export default { WrappedBinding };

const noopSpan = {
  setAttribute() {},
  setAttributes() {},
  end() {},
};
export function withSpan<T>(_name: string, fn: (span: typeof noopSpan) => T): T {
  return fn(noopSpan);
}
export function startSpan<T>(_name: string, fn: (span: typeof noopSpan) => T): T {
  return fn(noopSpan);
}
