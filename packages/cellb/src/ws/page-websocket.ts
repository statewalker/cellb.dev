import { type CellsWebSocketOptions, createWebSocketClass } from "./client.js";
import { PASSTHROUGH_ATTRIBUTE, pageScriptOptions } from "./page-script.js";
import { serviceWorkerConnector } from "./sw-connector.js";

export interface PageWebSocketOptions extends CellsWebSocketOptions {
  /**
   * Whether a socket to `url` (already resolved against the page, `http(s):` scheme) goes
   * through the ServiceWorker. Default: same origin as the page, outside `passthrough`.
   */
  routes?: (url: URL) => boolean;
  /** Path prefixes of this origin that stay on the network (the router's `root.passthrough`). */
  passthrough?: string[];
}

const INSTALLED = Symbol.for("cellb.pageWebSocket");

/**
 * Replaces `globalThis.WebSocket` on a page that a cellb router (`installProjectRouter`) controls:
 * a socket to a URL the router serves travels page → ServiceWorker → shard over MessagePorts
 * (a ServiceWorker cannot intercept WebSockets); every other URL opens a native socket. The
 * replacement keeps `instanceof WebSocket`, `WebSocket.prototype` and the static constants.
 * Idempotent; returns the native class.
 */
export function installPageWebSocket(options: PageWebSocketOptions = {}): typeof WebSocket {
  const g = globalThis as unknown as { WebSocket: typeof WebSocket } & Record<symbol, unknown>;
  const existing = g[INSTALLED] as typeof WebSocket | undefined;
  if (existing) return existing;
  const Native = g.WebSocket;
  // Not controlled (a hard reload bypasses the ServiceWorker): nothing to route through.
  if (!navigator.serviceWorker?.controller) return Native;
  const { routes, passthrough = [], ...socketOptions } = options;
  const routed =
    routes ??
    ((u: URL) =>
      u.origin === location.origin && !passthrough.some((p) => u.pathname.startsWith(p)));
  let Routed: typeof WebSocket | undefined;

  function PageWebSocket(
    this: unknown,
    url: string | URL,
    protocols?: string | string[],
  ): WebSocket {
    if (!new.target)
      throw new TypeError("Failed to construct 'WebSocket': Please use the 'new' operator");
    let u: URL;
    try {
      u = new URL(String(url), location.href);
    } catch {
      return new Native(url, protocols); // its SyntaxError
    }
    const http = new URL(u);
    if (http.protocol === "ws:") http.protocol = "http:";
    else if (http.protocol === "wss:") http.protocol = "https:";
    if (!routed(http)) return new Native(url, protocols);
    Routed ??= createWebSocketClass(serviceWorkerConnector(), socketOptions);
    // The socket keeps the ws(s): URL the page asked for (`socket.url`).
    if (u.protocol === "http:") u.protocol = "ws:";
    else if (u.protocol === "https:") u.protocol = "wss:";
    return new Routed(u.href, protocols ?? []);
  }
  for (const [k, v] of Object.entries({ CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }))
    Object.defineProperty(PageWebSocket, k, { value: v, enumerable: true });
  Object.defineProperty(PageWebSocket, "prototype", { value: Native.prototype });
  Object.defineProperty(PageWebSocket, "name", { value: "WebSocket" });
  Object.defineProperty(PageWebSocket, Symbol.hasInstance, {
    value: (v: unknown) => v instanceof Native || (Routed !== undefined && v instanceof Routed),
  });
  g.WebSocket = PageWebSocket as unknown as typeof WebSocket;
  g[INSTALLED] = Native;
  return Native;
}

/**
 * The classic script's entry (`dist/page-websocket.global.js`, which the router's
 * `root.pageScript` names): reads its options from the `<script>` tag the router inserted
 * (`data-passthrough`, a JSON array of path prefixes) and installs at once, before the page's
 * own scripts run.
 */
export function installFromCurrentScript(): void {
  const el =
    typeof document !== "undefined" ? (document.currentScript as HTMLScriptElement | null) : null;
  installPageWebSocket(pageScriptOptions(el?.getAttribute(PASSTHROUGH_ATTRIBUTE)));
}
