/** The host's gated globals (workers-globals-module.ts), read in the realm that runs the code. */
const hostOf = (realm: string) => `(${realm}.__cellsGlobals ?? {})`;

/**
 * The timer globals of browser Worker code, as JS expressions over the realm
 * that runs it: workerd's timers wait for the input lock (statewalker/cellb.dev#518), so these
 * are the host's gated ones, else the realm's own, called when used (a polyfill may wrap them
 * after the code loads). `scheduler.wait()` goes through them. Each expression is evaluated
 * once, when the code's globals are. `realm` names the realm in the code: a module bundled with
 * workersGlobalDefines reads `globalThis.setTimeout` as its own `setTimeout`, so it reads the
 * realm's through an alias.
 */
export function timerGlobals(realm = "globalThis") {
  const host = hostOf(realm);
  return {
    setTimeout: `(${host}.gatedSetTimeout ?? ((...a) => ${realm}.setTimeout(...a)))`,
    setInterval: `(${host}.gatedSetInterval ?? ((...a) => ${realm}.setInterval(...a)))`,
    clearTimeout: `(${host}.gatedClearTimer ?? ((h) => ${realm}.clearTimeout(h)))`,
    clearInterval: `(${host}.gatedClearInterval ?? ((h) => ${realm}.clearInterval(h)))`,
    scheduler: `((set) => ({ wait: (ms) => new ${realm}.Promise((resolve) => set(resolve, ms)) }))(${host}.gatedSetTimeout ?? ((...a) => ${realm}.setTimeout(...a)))`,
  } as const;
}

/** The timer globals over the realm itself (`globalThis`). */
export const TIMER_GLOBALS = timerGlobals();

/** workerd's `scheduler` global alone (TIMER_GLOBALS'), as a JS expression. */
export const SCHEDULER_EXPRESSION = TIMER_GLOBALS.scheduler;

/**
 * TIMER_GLOBALS as part of a browser bundle's injected globals module, with the
 * `Promise.withResolvers` workersGlobalDefines points at: the host's gated one when the project
 * handles cross-request promises (statewalker/cellb.dev#339), else the realm's.
 */
export function timersModuleSource(realm = "globalThis"): string {
  return [
    ...Object.entries(timerGlobals(realm)).map(([name, expr]) => `export const ${name} = ${expr};`),
    `export const __cellbPromiseWithResolvers = ${hostOf(realm)}.gatedWithResolvers ?? (() => ${realm}.Promise.withResolvers());`,
  ].join(" ");
}

/** `timersModuleSource` over the realm itself (`globalThis`). */
export const TIMERS_MODULE_SOURCE = timersModuleSource();
