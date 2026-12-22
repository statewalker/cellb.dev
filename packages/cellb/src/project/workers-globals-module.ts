/**
 * The "cellb:ws" module that workers-globals.ts imports: the runtime's own
 * Workers globals, loaded as an external module so user bundles share these instances.
 */
// Uint8Array base64/hex methods where the engine lacks them (Node 22), for every realm that
// runs Worker code (each host entry imports this module).
import "./uint8array-base64.js";
// SuppressedError where the engine lacks it (Node 22), for the same realms.
import "./suppressed-error.js";
import { URLPattern as URLPatternPolyfill } from "urlpattern-polyfill/urlpattern";
import { workersDOMException } from "../core/error-serialization.js";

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
