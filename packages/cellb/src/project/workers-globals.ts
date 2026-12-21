/**
 * Globals of the Workers runtime that browsers/Node lack or implement differently,
 * substituted into user bundles (esbuild `inject` on the server, webrun-modules `~deps`
 * in the browser) — the real globals are untouched. "cellb:ws" is resolved as an
 * EXTERNAL module (workers-globals-module.ts): if it were bundled, the injected `Response` would
 * also replace the `Response` that CellsResponse itself extends.
 */
import { network, pedanticWpt, standardBinaryType } from "cellb:compat";
import {
  gatedTimerCallback,
  WebSocketPair as LegacyWebSocketPair,
  PedanticWebSocket,
  StandardWebSocketPair,
  WebSocket as WorkersWebSocket,
  workersWebSocketWithin,
} from "cellb:ws";

export {
  CellsRequest as Request,
  CellsResponse as Response,
  CloseEvent,
  caches,
  HTMLRewriter,
  WebSocketRequestResponsePair,
} from "cellb:ws";

/**
 * The project's `pedantic_wpt` flag: `send()` while CONNECTING throws InvalidStateError. Client
 * sockets reach the addresses the bundle's internet service allows ("cellb:compat"'s `network`,
 * core/network.ts; by default public ones only).
 */
export const WebSocket = network
  ? workersWebSocketWithin(network, pedanticWpt)
  : pedanticWpt
    ? PedanticWebSocket
    : WorkersWebSocket;

/** The project's `websocket_standard_binary_type` flag ("cellb:compat", one per bundle). */
export const WebSocketPair = standardBinaryType ? StandardWebSocketPair : LegacyWebSocketPair;

/** workerd's `MessageChannel`: an idle port does not keep the Node host alive. */
export { WorkerdMessageChannel as MessageChannel } from "./workerd-message-channel.js";

/**
 * workerd's `scheduler`:`await scheduler.wait(ms)` is a promise-based setTimeout. Set outside a
 * Durable Object's open blockConcurrencyWhile() sections, it resolves once they end.
 */
export const scheduler = {
  wait: (ms: number) => new Promise<void>((resolve) => setTimeout(gatedTimerCallback(resolve), ms)),
};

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
