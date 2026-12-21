/**
 * The Workers globals substituted into browser bundles (`scheduler` aside, which is an
 * expression): each is read from the realm that runs the code. workers-globals.ts spells the
 * same list as static re-exports, because esbuild `inject` needs a literal module.
 */
export const WORKERS_GLOBAL_NAMES = [
  "Headers",
  "Request",
  "Response",
  "WebSocketPair",
  "caches",
  "HTMLRewriter",
  "WebSocketRequestResponsePair",
  "WebSocket",
  "CloseEvent",
  // The internet service's fetch (core/network.ts): by default public addresses only.
  "fetch",
  // Errors cloned in the project's enhanced_error_serialization mode (core/error-serialization.ts).
  "structuredClone",
  // One made with `new` has a stack, as workerd's (a browser's captures none).
  "DOMException",
] as const;

/**
 * esbuild `define`s reading each Workers global through the global object (`globalThis.X`,
 * `self.X`) as the substituted global, so `inject` supplies it there too: on workerd they are
 * properties of the global object (statewalker/cellb.dev#458). `"X" in globalThis` and an
 * assignment to `globalThis.X` are not rewritten.
 */
export function workersGlobalDefines(): Record<string, string> {
  const defines: Record<string, string> = {};
  for (const name of WORKERS_GLOBAL_NAMES) {
    defines[`globalThis.${name}`] = name;
    defines[`self.${name}`] = name;
  }
  // The injected globals module's own (statewalker/cellb.dev#339). `Promise` itself stays the
  // realm's: its identity is observable (`p.constructor === Promise`).
  defines["Promise.withResolvers"] = "__cellbPromiseWithResolvers";
  return defines;
}
