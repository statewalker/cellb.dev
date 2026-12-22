/**
 * nodejs_compat's timers of Worker code on a Node host (statewalker/cellb.dev#594): the bundle's
 * `node:timers` and its global `setImmediate` are Node's own, whose callback's exception would be an
 * uncaught exception of the host process, which ends a host that handles none. workerd runs them as
 * its timers (src/node/internal/internal_timers.ts, ServiceWorkerGlobalScope::setImmediate), whose
 * exceptions IoContext::run logs as the Worker's: here too (`loggedTimerCallback`). Everything else
 * stays Node's: the Timeout and Immediate objects, `clear*`, `util.promisify`. The bundle imports
 * this module as an external one (node-project.ts) and hands it Node's.
 */
import { eventScheduled } from "../core/critical-sections.js";

type Timer = (callback: unknown, ...args: unknown[]) => unknown;

/** What Worker code takes from Node's `node:timers`. */
export interface NodeTimers {
  setTimeout: Timer;
  setInterval: Timer;
  setImmediate: Timer;
}

type Clear = (handle: unknown) => void;
const nodeClear =
  (name: "clearTimeout" | "clearInterval" | "clearImmediate"): Clear =>
  (h) =>
    (globalThis as unknown as Record<string, Clear>)[name]?.(h);

/** `real(callback, ...args)` as the Worker's: logged, and cleared with its stateless event. */
const scheduled =
  (real: Timer, clear: Clear, once: boolean): Timer =>
  (callback, ...args) =>
    eventScheduled((run) => real(run, ...args), clear, callback, once);

// `util.promisify(setTimeout)` reads it: Node's own (node:timers/promises'), kept.
const PROMISIFY = Symbol.for("nodejs.util.promisify.custom");

/** `fn`, named `name`, with what `real` gives `util.promisify`. */
function keeping(name: string, fn: Timer, real: Timer): Timer {
  Object.defineProperty(fn, "name", { value: name });
  const custom = (real as unknown as Record<symbol, unknown>)[PROMISIFY];
  if (custom) Object.defineProperty(fn, PROMISIFY, { value: custom });
  return fn;
}

/**
 * Worker code's `setTimeout`, `setInterval` and `setImmediate` of `node:timers`: Node's (`real`),
 * whose callbacks' exceptions are logged as the Worker's uncaught ones; a callback that is no
 * function is Node's to refuse (workerd's node:timers throws Node's ERR_INVALID_ARG_TYPE too).
 */
export function workerNodeTimers(real: NodeTimers): NodeTimers {
  return {
    setTimeout: keeping(
      "setTimeout",
      scheduled(real.setTimeout, nodeClear("clearTimeout"), true),
      real.setTimeout,
    ),
    setInterval: keeping(
      "setInterval",
      scheduled(real.setInterval, nodeClear("clearInterval"), false),
      real.setInterval,
    ),
    setImmediate: keeping(
      "setImmediate",
      scheduled(real.setImmediate, nodeClear("clearImmediate"), true),
      real.setImmediate,
    ),
  };
}

/**
 * nodejs_compat_v2's global `setImmediate` of Worker code: workerd's
 * ServiceWorkerGlobalScope::setImmediate refuses a callback that is no function with its own
 * TypeError, and runs the callback as a timer, logged; it is Node's otherwise (`real()`, the
 * realm's when called, as fake timers replace it).
 */
export function workerSetImmediate(real: () => Timer): Timer {
  return keeping(
    "setImmediate",
    (callback, ...args) => {
      if (typeof callback !== "function")
        throw new TypeError(
          "Failed to execute 'setImmediate' on 'ServiceWorkerGlobalScope': parameter 1 is not of type 'function'.",
        );
      return scheduled(real(), nodeClear("clearImmediate"), true)(callback, ...args);
    },
    real(),
  );
}
