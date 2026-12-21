/**
 * workerd's `scheduler` global as a JS expression, for a site's modules (see workers-globals.ts):
 * its timers are the host's gated ones (`__cellsGlobals.gatedSetTimeout`, as TIMERS_MODULE_SOURCE
 * below), so that one set outside a Durable Object's open blockConcurrencyWhile() sections waits
 * for them; the realm's own without.
 */
export const SCHEDULER_EXPRESSION =
  "({ wait: (ms) => new Promise((resolve) => (globalThis.__cellsGlobals?.gatedSetTimeout ?? globalThis.setTimeout)(resolve, ms)) })";

/**
 * The timer globals of a browser bundle (part of its injected globals module): workerd's timers
 * wait for the input lock (statewalker/cellb.dev#518), so these are the host's gated ones
 * (workers-globals-module.ts), else the realm's own, called when used (a polyfill may wrap them
 * after the bundle loads). `scheduler.wait()` goes through them.
 */
export const TIMERS_MODULE_SOURCE = [
  "const timersRealm = globalThis, timersHost = timersRealm.__cellsGlobals ?? {};",
  "export const setTimeout = timersHost.gatedSetTimeout ?? ((...a) => timersRealm.setTimeout(...a));",
  "export const setInterval = timersHost.gatedSetInterval ?? ((...a) => timersRealm.setInterval(...a));",
  "export const clearTimeout = timersHost.gatedClearTimer ?? ((h) => timersRealm.clearTimeout(h));",
  "export const clearInterval = timersHost.gatedClearInterval ?? ((h) => timersRealm.clearInterval(h));",
  "export const scheduler = { wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };",
  // `Promise.withResolvers` (workersGlobalDefines): through an alias, which the define leaves.
  "const timersPromise = Promise;",
  "export const __cellbPromiseWithResolvers = timersHost.gatedWithResolvers ?? (() => timersPromise.withResolvers());",
].join(" ");
