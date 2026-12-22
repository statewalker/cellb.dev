/**
 * The "cellb:ws" module that workers-globals.ts imports: the runtime's own
 * Workers globals, loaded as an external module so user bundles share these instances.
 */
// Uint8Array base64/hex methods where the engine lacks them (Node 22), for every realm that
// runs Worker code (each host entry imports this module).
import "./uint8array-base64.js";
// SuppressedError where the engine lacks it (Node 22), for the same realms.
import "./suppressed-error.js";
// Every Blob's stream knows its length, as workerd's (statewalker/cellb.dev#604).
import "./blob-stream-lengths.js";
import { URLPattern as URLPatternPolyfill } from "urlpattern-polyfill/urlpattern";
import {
  gatedClearInterval,
  gatedClearTimer,
  gatedSetInterval,
  gatedSetTimeout,
} from "../core/critical-sections.js";
import { workersDOMException } from "../core/error-serialization.js";
import {
  type NodeGlobalTimers,
  type NumberTimers,
  nodeGlobalTimers,
  numberTimers,
  type TimerFunctions,
} from "../core/workerd-timers.js";

export {
  Cache,
  CacheStorage,
  unconfiguredCaches as caches,
  workerCaches,
} from "../bindings/cache.js";
export { structuredCloneFor } from "../core/error-serialization.js";

/**
 * Worker code's `DOMException`: as workerd's, one made with `new` has a stack (a Proxy of a
 * browser's, which captures none; the realm's own on Node).
 */
export const DOMException = workersDOMException();
/**
 * Worker code's `URLPattern`, which workerd has at every date (statewalker/cellb.dev#584): the
 * realm's where it has one (Chromium's, Node.js 24's), else (Node.js 22) urlpattern-polyfill's,
 * the standard one too; never installed in the realm.
 */
export const URLPattern: typeof URLPatternPolyfill =
  (globalThis as { URLPattern?: typeof URLPatternPolyfill }).URLPattern ?? URLPatternPolyfill;

/**
 * Worker code's timers without `enable_nodejs_global_timers`: numbers, as workerd's own, over the
 * gated timers (the input gate, a callback's exception logged; core/workerd-timers.ts).
 */
export const numberWorkerTimers: NumberTimers = numberTimers({
  setTimeout: gatedSetTimeout,
  setInterval: gatedSetInterval,
  clearTimeout: gatedClearTimer,
  clearInterval: gatedClearInterval,
});
/** With it: node:timers' `Timeout` objects, each over one of those numbers. */
export const nodeWorkerTimers: NodeGlobalTimers = nodeGlobalTimers(numberWorkerTimers);

/** The timer globals of Worker code by its `enable_nodejs_global_timers`. */
export function workerTimersOf(nodejsGlobalTimers: boolean): NumberTimers | NodeGlobalTimers {
  return nodejsGlobalTimers ? nodeWorkerTimers : numberWorkerTimers;
}

/**
 * Those timers as a host gives them in `__cellsGlobals`, under the names a browser bundle's and
 * a site's timer globals read (scheduler.ts's TIMER_GLOBALS).
 */
export function hostTimerGlobals(nodejsGlobalTimers: boolean): {
  gatedSetTimeout: TimerFunctions["setTimeout"];
  gatedSetInterval: TimerFunctions["setInterval"];
  gatedClearTimer: TimerFunctions["clearTimeout"];
  gatedClearInterval: TimerFunctions["clearInterval"];
} {
  const timers = workerTimersOf(nodejsGlobalTimers);
  return {
    gatedSetTimeout: timers.setTimeout,
    gatedSetInterval: timers.setInterval,
    gatedClearTimer: timers.clearTimeout,
    gatedClearInterval: timers.clearInterval,
  };
}
export { HTMLRewriter } from "../bindings/html-rewriter.js";
export {
  gatedClearInterval,
  gatedClearTimer,
  gatedSetInterval,
  gatedSetTimeout,
  gatedTimerCallback,
  gatedWithResolvers,
} from "../core/critical-sections.js";
export { currentWorkerDispatch, workerEventGlobals } from "../core/dispatch-exceptions.js";
export { WorkersHeaders } from "../ws/fetch-text.js";
export {
  CellsResponse,
  PedanticWorkersWebSocket as PedanticWebSocket,
  StandardWebSocketPair,
  WebSocketPair,
  WebSocketRequestResponsePair,
  WorkersCloseEvent as CloseEvent,
  WorkersWebSocket as WebSocket,
  webSocketPairClass,
  workersWebSocketWithin,
} from "../ws/server.js";
export { CellsRequest } from "../ws/upgrade.js";
export {
  WorkersAbortController as AbortController,
  WorkersAbortSignal as AbortSignal,
} from "../ws/workers-abort.js";
export {
  PedanticWorkersResponse,
  RedirectErrorWorkersRequest,
  requestClassOf,
  responseClassOf,
  WorkersRequest,
  WorkersResponse,
  workersFetch,
} from "../ws/workers-fetch.js";
// Not bundled into each Worker: there `globalThis.MessageChannel` is the Worker's own global
// (workersGlobalDefines), the guarded class built over this one.
export { WorkerdMessageChannel } from "./workerd-message-channel.js";
export { unimplementedImportScripts } from "./workers-import-scripts.js";
