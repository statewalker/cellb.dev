/**
 * workerd's `scheduler` global as a JS expression, for browser bundles and sites (see
 * workers-globals.ts): its timers go through the realm's `__cellsGatedTimer`
 * (`gatedTimerCallback`, installed by the host that runs the code), so that one set outside a
 * Durable Object's open blockConcurrencyWhile() sections waits for them; a plain timer without.
 */
export const SCHEDULER_EXPRESSION =
  "({ wait: (ms) => new Promise((resolve) => setTimeout((globalThis.__cellsGatedTimer ?? ((cb) => cb))(resolve), ms)) })";
