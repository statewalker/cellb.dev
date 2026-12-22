import { GLOBAL_TIMERS_SOURCE } from "./workers-global-names.js";

/** The host's gated globals (workers-globals-module.ts), read in the realm that runs the code. */
const HOST = "(globalThis.__cellsGlobals ?? {})";

/**
 * The realm's own timer `name`, called when used, read through a parameter: a bundle built with
 * workersGlobalDefines reads `globalThis.setTimeout` as the timer its globals module exports,
 * which in the module these expressions make would be the expression's own (a call of itself).
 */
const realmTimer = (name: string, params: string) =>
  `((realm) => (${params}) => realm.${name}(${params}))(globalThis)`;

/**
 * The timer globals of browser Worker code, as JS expressions over the realm
 * that runs it: workerd's timers wait for the input lock (statewalker/cellb.dev#518), so these
 * are the host's gated ones, else the realm's own, called when used (a polyfill may wrap them
 * after the code loads). `scheduler.wait()` goes through them. Each expression is evaluated
 * once, when the code's globals are.
 */
export const TIMER_GLOBALS = {
  setTimeout: `(${HOST}.gatedSetTimeout ?? ${realmTimer("setTimeout", "...a")})`,
  setInterval: `(${HOST}.gatedSetInterval ?? ${realmTimer("setInterval", "...a")})`,
  clearTimeout: `(${HOST}.gatedClearTimer ?? ${realmTimer("clearTimeout", "h")})`,
  clearInterval: `(${HOST}.gatedClearInterval ?? ${realmTimer("clearInterval", "h")})`,
  scheduler: `((set) => ({ wait: (ms) => new globalThis.Promise((resolve) => set(resolve, ms)) }))(${HOST}.gatedSetTimeout ?? ${realmTimer("setTimeout", "...a")})`,
} as const;

/** workerd's `scheduler` global alone (TIMER_GLOBALS'), as a JS expression. */
export const SCHEDULER_EXPRESSION = TIMER_GLOBALS.scheduler;

/**
 * TIMER_GLOBALS as part of a browser bundle's injected globals module, with the
 * `Promise.withResolvers` workersGlobalDefines points at: the host's gated one when the project
 * handles cross-request promises (statewalker/cellb.dev#339), else the realm's.
 */
export const TIMERS_MODULE_SOURCE = [
  ...Object.entries(TIMER_GLOBALS).map(([name, expr]) => `export const ${name} = ${expr};`),
  // The timers through the global object (workersGlobalDefines).
  GLOBAL_TIMERS_SOURCE,
  `export const __cellbPromiseWithResolvers = ${HOST}.gatedWithResolvers ?? (() => globalThis.Promise.withResolvers());`,
].join(" ");
