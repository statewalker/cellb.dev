/**
 * workerd's `js.logWarning()`: a warning about what Worker code does (an event listener
 * returning a value, statewalker/cellb.dev#601), which workerd sends to the inspector's console
 * alone (DevTools; `Runtime.consoleAPICalled` of type warning) and logs as a `console warning`
 * line under `workerd --verbose`, never to the Worker's own logs (jsg/setup.h, io/worker.c++
 * Worker::Isolate::logMessage). With neither, as under a plain `workerd serve`, it goes nowhere.
 *
 * CellB sends it where the host of the realm says (setRuntimeWarningSink): on Node, to
 * node:inspector's console (project/node-runtime-warnings.ts: a `node --inspect` DevTools shows
 * it). A browser host sets no sink, and nothing is said there (docs/gaps.md).
 */

/** Where this realm's warnings go (one slot per realm, whichever copy of this module sets it). */
const SINK = Symbol.for("cellb.runtimeWarning");

/** A realm's inspector console: what takes workerd's `js.logWarning()` messages. */
export type RuntimeWarningSink = (message: string) => void;

/** Sends this realm's runtime warnings to `sink` (undefined: nowhere). */
export function setRuntimeWarningSink(sink: RuntimeWarningSink | undefined): void {
  Object.defineProperty(globalThis, SINK, { value: sink, configurable: true, writable: true });
}

/** One of workerd's `js.logWarning()` messages, sent where this realm's sink says. */
export function logRuntimeWarning(message: string): void {
  const sink = (globalThis as Record<symbol, unknown>)[SINK];
  if (typeof sink !== "function") return;
  try {
    (sink as RuntimeWarningSink)(message);
  } catch {
    // A warning never changes what the Worker's code does.
  }
}
