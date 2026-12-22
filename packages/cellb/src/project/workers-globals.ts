/**
 * Globals of the Workers runtime that browsers/Node lack or implement differently,
 * substituted into user bundles (esbuild `inject` on the server, webrun-modules `~deps`
 * in the browser) — the real globals are untouched. "cellb:ws" is resolved as an
 * EXTERNAL module (workers-globals-module.ts): if it were bundled, the injected `Response` would
 * also replace the `Response` that CellsResponse itself extends.
 */
import {
  cacheBinding,
  cacheOption,
  closeReasonByteLimit,
  Cloudflare as compatCloudflare,
  crossRequestPromises,
  enhancedErrors,
  Navigator,
  navigator,
  network,
  pedanticWpt,
  redirectError,
  standardBinaryType,
} from "cellb:compat";
import { globalsFlags as globalsFlagsAny } from "cellb:globals-flags";
import {
  CachelessRedirectErrorWorkersRequest,
  CachelessWorkersRequest,
  gatedClearInterval,
  gatedClearTimer,
  gatedSetInterval,
  gatedSetTimeout,
  gatedWithResolvers,
  PedanticWebSocket,
  PedanticWorkersResponse,
  RedirectErrorWorkersRequest,
  structuredCloneFor,
  unimplementedImportScripts,
  WorkersRequest,
  WorkersResponse,
  WebSocket as WorkersWebSocket,
  webSocketPairClass,
  workerCaches,
  workersWebSocketWithin,
} from "cellb:ws";

import type { WorkerGlobalsFlags } from "./worker-globals-flags.js";

/** The bundle's flags for the globals below ("cellb:globals-flags", worker-globals-flags.ts). */
const globalsFlags = globalsFlagsAny as WorkerGlobalsFlags;

export {
  Cache,
  CacheStorage,
  CloseEvent,
  DOMException,
  HTMLRewriter,
  WebSocketRequestResponsePair,
  WorkersHeaders as Headers,
} from "cellb:ws";

// The realm's own, as `scheduler.wait()` uses it.
const NativePromise = globalThis.Promise;

/**
 * workerd's `Request`: with the project's `fetch_redirect_error` flag, it takes
 * `redirect: "error"` (statewalker/cellb.dev#532); its RequestInit's `cache` only with
 * `cache_option_enabled`.
 */
export const Request = redirectError
  ? cacheOption
    ? RedirectErrorWorkersRequest
    : CachelessRedirectErrorWorkersRequest
  : cacheOption
    ? WorkersRequest
    : CachelessWorkersRequest;

/**
 * workerd's `Response`: a status text and headers of any text (statewalker/cellb.dev#530); with
 * the project's `pedantic_wpt` flag, a status text is the Fetch standard's reason phrase.
 */
export const Response = pedanticWpt ? PedanticWorkersResponse : WorkersResponse;

/**
 * workerd's `caches` (statewalker/cellb.dev#534): the Worker's own, over its scope's cache binding
 * ("cellb:compat"'s `cacheBinding`), which the runtime points at its cache service, its matches
 * of its `Response`; code without a scope has no cache (`No Cache was configured`).
 */
export const caches = workerCaches(cacheBinding, Response);

/**
 * The project's `pedantic_wpt` flag: `send()` while CONNECTING throws InvalidStateError; its
 * `websocket_standard_binary_type`: a client starts as "blob", else "arraybuffer". Client
 * sockets reach the addresses the bundle's internet service allows ("cellb:compat"'s `network`,
 * core/network.ts; by default public ones only).
 */
export const WebSocket = network
  ? workersWebSocketWithin(network, pedanticWpt, standardBinaryType)
  : pedanticWpt
    ? PedanticWebSocket
    : WorkersWebSocket;

/**
 * The project's `websocket_standard_binary_type`, `pedantic_wpt` and
 * `websocket_close_reason_byte_limit` flags ("cellb:compat", one per bundle), and its
 * `web_socket_auto_reply_to_close` ("cellb:globals-flags").
 */
export const WebSocketPair = webSocketPairClass({
  standardBinaryType,
  pedanticWpt,
  reasonByteLimit: closeReasonByteLimit,
  autoReplyToClose: globalsFlags.autoReplyToClose,
  enhancedErrors,
});

/**
 * workerd's `structuredClone`: errors in the project's `enhanced_error_serialization` mode
 * ("cellb:compat"; core/error-serialization.ts), their stacks kept.
 */
export const structuredClone = structuredCloneFor(enhancedErrors);

/**
 * The Workers globals Worker code may assign (workersGlobalDefines' `writableGlobalDefines`):
 * workerd's `navigator` and `Navigator` for the project's `global_navigator` and
 * `enable_navigator_language` flags ("cellb:compat", one per bundle).
 */
export const __cellbWritableGlobals = {
  navigator,
  Navigator,
  // workerd's without no_global_importscripts (worker-globals-flags.ts), else none.
  importScripts: globalsFlags.importScripts ? unimplementedImportScripts : undefined,
};

/**
 * workerd's `Cloudflare`, whose `compatibilityFlags` are the project's own, compiled from its
 * date and flags ("cellb:compat", one per bundle; core/workerd-extensions.ts).
 */
export const Cloudflare = compatCloudflare;

/** workerd's `MessageChannel`: an idle port does not keep the Node host alive. */
export { WorkerdMessageChannel as MessageChannel } from "./workerd-message-channel.js";

/**
 * workerd's `scheduler`:`await scheduler.wait(ms)` is a promise-based setTimeout. Set outside a
 * Durable Object's open blockConcurrencyWhile() sections, it resolves once they end.
 */
export const scheduler = {
  wait: (ms: number) => new NativePromise<void>((resolve) => gatedSetTimeout(resolve, ms)),
};

/**
 * workerd's timers wait for the input lock: in a Durable Object, a `setTimeout`/`setInterval`
 * callback set outside its open blockConcurrencyWhile() sections fires once they have ended
 * (statewalker/cellb.dev#518).
 */
export const setTimeout = gatedSetTimeout;
export const setInterval = gatedSetInterval;
export const clearTimeout = gatedClearTimer;
export const clearInterval = gatedClearInterval;

/**
 * `Promise.withResolvers` (workersGlobalDefines points it here): with
 * `handle_cross_request_promise_resolution`, a Durable Object's promise settled from another
 * request waits for the object's open blockConcurrencyWhile() sections (statewalker/cellb.dev#339).
 */
export const __cellbPromiseWithResolvers = crossRequestPromises
  ? gatedWithResolvers
  : () => (NativePromise as unknown as { withResolvers(): unknown }).withResolvers();

/**
 * workerd's global `addEventListener`/`removeEventListener`/`dispatchEvent` (Node): the Worker's
 * own event target, held by the scope of the runtime whose event runs now
 * (core/worker-rejections.ts, read here through its key), which dispatches `unhandledrejection`
 * and `rejectionhandled`. Outside any event (module evaluation) the realm's own, if it has one,
 * else one of this bundle's own.
 */
const REJECTIONS = Symbol.for("cellb.workerRejections");
const ownEvents = new EventTarget();
const workerEvents = (): EventTarget => {
  const scope = (globalThis as Record<symbol, unknown>)[REJECTIONS] as
    | { getStore(): { events?: EventTarget } | undefined }
    | undefined;
  const events = scope?.getStore()?.events;
  if (events) return events;
  const g = globalThis as Partial<EventTarget>;
  return typeof g.addEventListener === "function"
    ? (globalThis as unknown as EventTarget)
    : ownEvents;
};
export function addEventListener(...args: Parameters<EventTarget["addEventListener"]>): void {
  workerEvents().addEventListener(...args);
}
export function removeEventListener(...args: Parameters<EventTarget["removeEventListener"]>): void {
  workerEvents().removeEventListener(...args);
}
export function dispatchEvent(event: Event): boolean {
  return workerEvents().dispatchEvent(event);
}
