/**
 * Globals of the Workers runtime that browsers/Node lack or implement differently,
 * substituted into user bundles (esbuild `inject` on the server, webrun-modules `~deps`
 * in the browser) — the real globals are untouched. "cellb:ws" is resolved as an
 * EXTERNAL module (workers-globals-module.ts): if it were bundled, the injected `Response` would
 * also replace the `Response` that CellsResponse itself extends.
 */
import {
  cacheBinding,
  closeReasonByteLimit,
  Cloudflare as compatCloudflare,
  crossRequestPromises,
  enhancedErrors,
  Navigator,
  navigator,
  network,
  pedanticWpt,
  requestPolicy,
  standardBinaryType,
  workerDispatch,
} from "cellb:compat";
import { globalsFlags as globalsFlagsAny } from "cellb:globals-flags";
import {
  currentWorkerDispatch,
  gatedSetTimeout,
  gatedWithResolvers,
  PedanticWebSocket,
  requestClassOf,
  responseClassOf,
  structuredCloneFor,
  unimplementedImportScripts,
  WorkerdMessageChannel,
  WebSocket as WorkersWebSocket,
  webSocketPairClass,
  workerCaches,
  workerEventGlobals,
  workersWebSocketWithin,
  workerTimersOf,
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
  URLPattern,
  WebSocketRequestResponsePair,
  WorkersHeaders as Headers,
} from "cellb:ws";

// The realm's own, as `scheduler.wait()` uses it.
const NativePromise = globalThis.Promise;

/**
 * workerd's `Request`, reading the project's flags ("cellb:compat"'s `requestPolicy`): the
 * methods it takes, its `cache` modes (statewalker/cellb.dev#274), and `redirect: "error"` under
 * `fetch_redirect_error` (statewalker/cellb.dev#532).
 */
export const Request = requestClassOf(requestPolicy);

/**
 * workerd's `Response`: a status text and headers of any text (statewalker/cellb.dev#530); with
 * the project's `pedantic_wpt` flag, a status text is the Fetch standard's reason phrase; its
 * bodies read by the project's flags (`requestPolicy`: iterables, statewalker/cellb.dev#274).
 */
export const Response = responseClassOf(requestPolicy, pedanticWpt);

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
 * `web_socket_auto_reply_to_close` and `increase_websocket_message_size` ("cellb:globals-flags").
 */
export const WebSocketPair = webSocketPairClass({
  standardBinaryType,
  pedanticWpt,
  reasonByteLimit: closeReasonByteLimit,
  autoReplyToClose: globalsFlags.autoReplyToClose,
  enhancedErrors,
  largeMessages: globalsFlags.largeWebSocketMessages,
});

/**
 * workerd's `structuredClone`: errors in the project's `enhanced_error_serialization` mode
 * ("cellb:compat"; core/error-serialization.ts), their stacks kept.
 */
export const structuredClone = structuredCloneFor(enhancedErrors);

/**
 * workerd's `Cloudflare`, whose `compatibilityFlags` are the project's own, compiled from its
 * date and flags ("cellb:compat", one per bundle; core/workerd-extensions.ts).
 */
export const Cloudflare = compatCloudflare;

/**
 * `self`, the Worker's global scope: the global object, as on workerd and in a browser worker
 * (statewalker/cellb.dev#581). Node's realm has none; Worker code gets this one by name (and as
 * `globalThis.self` and `self.self`, workersGlobalDefines), the realm left without a `self`.
 */
export const self: typeof globalThis = globalThis;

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
 * (statewalker/cellb.dev#518). They return numbers, or node:timers' `Timeout` objects under
 * `enable_nodejs_global_timers` (statewalker/cellb.dev#582, core/workerd-timers.ts).
 */
const timers = workerTimersOf(globalsFlags.nodejsGlobalTimers);
export const setTimeout = timers.setTimeout;
export const setInterval = timers.setInterval;
export const clearTimeout = timers.clearTimeout;
export const clearInterval = timers.clearInterval;

/**
 * `self` and the timers as Worker code reads and writes them, by name and through the global
 * object (`setTimeout`, `globalThis.setTimeout`, `self.self`: workersGlobalDefines'
 * `ownGlobalDefines`): one writable property each, as on workerd.
 */
export const __cellbOwnGlobals = {
  self,
  setTimeout,
  setInterval,
  clearTimeout,
  clearInterval,
  scheduler,
};

/**
 * `Promise.withResolvers` (workersGlobalDefines points it here): with
 * `handle_cross_request_promise_resolution`, a Durable Object's promise settled from another
 * request waits for the object's open blockConcurrencyWhile() sections (statewalker/cellb.dev#339).
 */
export const __cellbPromiseWithResolvers = crossRequestPromises
  ? gatedWithResolvers
  : () => (NativePromise as unknown as { withResolvers(): unknown }).withResolvers();

/**
 * workerd's event targets and global scope (core/dispatch-exceptions.ts): a listener's exception
 * is the Worker's, under its `spec_compliant_dispatch_exceptions` (reported, or propagated), never
 * an uncaught exception of the Node host. The Worker is the one whose event runs now (its
 * runtime's scope, core/worker-rejections.ts), else the bundle's own ("cellb:compat", which the
 * host shares with the Worker's runtime): its global scope dispatches `unhandledrejection` and
 * `rejectionhandled`, and the `error` events of what is reported. `MessageChannel`'s idle ports do
 * not keep the Node host alive (workerd-message-channel.ts).
 */
const events = workerEventGlobals(() => currentWorkerDispatch() ?? workerDispatch, {
  MessageChannel: WorkerdMessageChannel,
});
export const EventTarget = events.EventTarget;
export const AbortController = events.AbortController;
export const AbortSignal = events.AbortSignal;
export const ErrorEvent = events.ErrorEvent;
export const addEventListener = events.addEventListener;
export const removeEventListener = events.removeEventListener;
export const dispatchEvent = events.dispatchEvent;
export const reportError = events.reportError;
export const queueMicrotask = events.queueMicrotask;

// The realm's own classes, read through a name the defines below do not rewrite.
const realm = globalThis as unknown as Record<string, unknown>;
const realmIf = (on: boolean, name: string) => (on ? realm[name] : undefined);

/**
 * The Workers globals Worker code may assign, and those its flags may leave out
 * (workersGlobalDefines' `writableGlobalDefines`): workerd's `navigator` and `Navigator` for the
 * project's `global_navigator` and `enable_navigator_language` flags ("cellb:compat", one per
 * bundle), and the classes of worker-globals-flags.ts's `hiddenGlobalsOf`.
 */
export const __cellbWritableGlobals = {
  navigator,
  Navigator,
  // workerd's without no_global_importscripts (worker-globals-flags.ts), else none.
  importScripts: globalsFlags.importScripts ? unimplementedImportScripts : undefined,
  // expose_global_message_channel (on from 2025-08-15), else neither.
  MessageChannel: globalsFlags.messageChannel ? events.MessageChannel : undefined,
  MessagePort: realmIf(globalsFlags.messageChannel, "MessagePort"),
  // enable_global_performance_classes or enable_nodejs_perf_hooks_module, else none.
  Performance: realmIf(globalsFlags.performanceClasses, "Performance"),
  PerformanceEntry: realmIf(globalsFlags.performanceClasses, "PerformanceEntry"),
  PerformanceMark: realmIf(globalsFlags.performanceClasses, "PerformanceMark"),
  PerformanceMeasure: realmIf(globalsFlags.performanceClasses, "PerformanceMeasure"),
  PerformanceResourceTiming: realmIf(globalsFlags.performanceClasses, "PerformanceResourceTiming"),
  PerformanceObserver: realmIf(globalsFlags.performanceClasses, "PerformanceObserver"),
  PerformanceObserverEntryList: realmIf(
    globalsFlags.performanceClasses,
    "PerformanceObserverEntryList",
  ),
  // temporal (on from 2026-12-01), else none; Node.js has none to give.
  Temporal: realmIf(globalsFlags.temporal, "Temporal"),
  // workerd has none.
  EventCounts: undefined,
};
