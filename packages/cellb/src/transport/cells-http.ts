import { serializeError } from "@statewalker/webrun-streams";
import { toAnotherNode } from "../core/handles.js";
import { DurableObjectNamespace, type DurableObjectStub } from "../core/namespace.js";
import { withUrl } from "../core/request-body.js";
import type { CellRuntime } from "../core/runtime.js";
import type { ValueCodec } from "../ports.js";
import { isServiceCall, serveServiceCall } from "../project/service-bindings.js";
import { v8Codec } from "../v8/codec.js";
import { disconnectsWith } from "../ws/request-signal.js";
import { type CfWebSocket, takeClientPort } from "../ws/server.js";
import { withHeaders, withUpgrade } from "../ws/upgrade.js";
import { hostResponse, incomingRequest, lineCarries, reasonPhrase } from "../ws/workers-fetch.js";
import {
  control,
  H,
  httpEndpoint,
  keepUpgrade,
  postVia,
  type Send,
  withScheme,
} from "./cells-link.js";

/**
 * Everything a remote caller can do with a cell host is expressed as HTTP:
 * worker ingress, `stub.fetch()`, JS-RPC calls and the bindings descriptor.
 * The resulting `(Request) ⇒ Response` handler can then ride ANY webrun-wire
 * transport: a MessagePort (webrun-rpc), a WebSocket (webrun-streams-ws),
 * WebRTC / libp2p peers (httpeers) — via webrun-http-streams' Duplex seam.
 *
 * Control headers mark internal requests. TRUST MODEL: this handler is for an
 * internal link (page ⇄ worker, owner ⇄ forwarder). Public ingress must call
 * `runtime.fetch` directly, never this handler, or clients could address
 * objects without going through the Worker's own routing.
 */
const CT_VALUES = "application/x-cellb-values";

export interface CellsHttpOptions {
  codec?: ValueCodec;
  /**
   * A stub.fetch answered 101 with a WebSocket: hand the client end's port to the
   * caller out of band (the HTTP link cannot carry ports). Without it, WebSocket
   * upgrades cannot cross this link.
   */
  onUpgrade?: (id: string, port: MessagePort, protocol?: string) => void;
  /**
   * A stub.fetch answered 101 with a WebSocket, and the transport carries ports itself (a
   * ServiceWorker's sockets): the 101, its `webSocket` included, is returned as it is, for the
   * transport to hand the client end over.
   */
  passUpgrades?: boolean;
}

/** Server side: exposes a runtime as one HTTP handler. */
export function errorResponse(e: unknown, status = 500): Response {
  return Response.json(serializeError(e), { status, headers: { [H.kind]: "error" } });
}

export function cellsHttpHandler(
  runtime: CellRuntime,
  opts: CellsHttpOptions = {},
): (req: Request) => Promise<Response> {
  const codec = opts.codec ?? v8Codec; // the runtime's default: V8 serialization
  return async (incoming) => {
    const req = await restoreScheme(await restoreRoute(incoming));
    const kind = req.headers.get(H.kind);
    if (!kind) return servePageRequest(req, (inner) => runtime.fetch(inner));
    try {
      if (kind === "describe")
        return Response.json({
          bindings: runtime.durableObjectBindings,
          // The far side derives the same ids only with the same namespace keys.
          keys: Object.fromEntries(
            Object.keys(runtime.durableObjectBindings).map((b) => [
              b,
              // A class reached only through ctx.exports has no namespace in env.
              ((runtime.env[b] ?? runtime.localNamespace?.(b)) as { namespaceKey?: string })
                ?.namespaceKey,
            ]),
          ),
        });
      // A call through a service binding between projects (#192), to this project's entrypoint.
      if (isServiceCall(req)) return serveServiceCall(req, runtime);
      const stub = stubOf(
        runtime,
        req.headers.get(H.binding) ?? "",
        req.headers.get(H.target) ?? "",
      );
      if (kind === "fetch") {
        const wsId = req.headers.get(H.ws);
        // The caller's Cookie, carried as H.cookie (a browser drops it from a rebuilt Request).
        const cookie = req.headers.get(H.cookie);
        let inner = cookie ? withHeaders(stripControl(req), { cookie }) : stripControl(req);
        const upgrade = req.headers.get(H.upgrade);
        if (upgrade) {
          const offered = req.headers.get(H.wsProtocol);
          inner = withUpgrade(
            inner,
            upgrade,
            offered ? { "Sec-WebSocket-Protocol": offered } : undefined,
          );
        }
        // The bytes of the object's answer: the UTF-8 of what it set (statewalker/cellb.dev#530).
        // A request that arrived: the stub hands a redirect back (statewalker/cellb.dev#532).
        const answer = await stub.fetch(incomingRequest(inner));
        const res = hostResponse(answer) as Response & { webSocket?: CfWebSocket | null };
        // Its Set-Cookie, carried as H.setCookie (a browser drops it from a rebuilt Response), and
        // its reason phrase as H.statusText where the status line would not carry it as it is (an
        // empty one, statewalker/cellb.dev#274).
        if (res.status !== 101 || !res.webSocket)
          return tunnelSetCookies(res, reasonPhrase(answer));
        if (opts.passUpgrades && !wsId) return res;
        if (!wsId || !opts.onUpgrade)
          throw new Error("WebSocket upgrade cannot cross this link (no control channel)");
        const protocol = res.headers.get("Sec-WebSocket-Protocol") ?? undefined;
        opts.onUpgrade(wsId, takeClientPort(res.webSocket), protocol);
        return new Response(null, {
          status: 200,
          headers: {
            [H.wsAccepted]: wsId,
            ...(protocol ? { "Sec-WebSocket-Protocol": protocol } : {}),
          },
        });
      }
      if (kind === "rpc") {
        const args = codec.decode(new Uint8Array(await req.arrayBuffer())) as unknown[];
        const result = await stub[req.headers.get(H.method) ?? ""](...args);
        return new Response(codec.encode(toAnotherNode(result)) as BodyInit, {
          headers: { "content-type": CT_VALUES },
        });
      }
      throw new Error(`Unknown cellb request kind "${kind}"`);
    } catch (e) {
      return errorResponse(e);
    }
  };
}

function stubOf(runtime: CellRuntime, binding: string, target: string): DurableObjectStub {
  // A class reached only through ctx.exports has no namespace in env: the call was routed here,
  // its owner, so it is served by the local namespace.
  const ns = runtime.env[binding] ?? runtime.localNamespace?.(binding);
  if (!(ns instanceof DurableObjectNamespace))
    throw new Error(`Unknown Durable Object binding "${binding}"`);
  if (target.startsWith("name:")) return ns.getByName(target.slice(5));
  if (target.startsWith("id:")) return ns.get(ns.idFromString(target.slice(3)));
  throw new Error(`Invalid Durable Object target "${target}"`);
}

export interface RemoteRuntime {
  /** Ingress into the remote Worker's default fetch handler. */
  fetch(req: Request): Promise<Response>;
  /** Namespaces whose stubs send HTTP over the link (idFromName computed locally). */
  readonly env: Record<string, DurableObjectNamespace>;
}

/** Client side over any `send` (fetchOverDuplex over a port / WebSocket / peer, or the handler itself). */
export async function remoteRuntime(
  send: Send,
  opts: CellsHttpOptions = {},
): Promise<RemoteRuntime> {
  const codec = opts.codec ?? v8Codec; // the runtime's default: V8 serialization
  const post = postVia(send);
  const described = await post(control("describe", {}));
  const { bindings, keys } = (await described.json()) as {
    bindings: Record<string, string>;
    keys?: Record<string, string>;
  };
  const env: Record<string, DurableObjectNamespace> = {};
  for (const [binding, className] of Object.entries(bindings))
    env[binding] = new DurableObjectNamespace(
      keys?.[binding] ?? className,
      (id) => () => httpEndpoint(post, codec, binding, className, id),
    );
  return { env, fetch: (req) => send(withScheme(req)) };
}

/**
 * The url the request was meant for, where a router changed it to route it: a call between
 * shards carries its own (`H.url`), and with stripBase the router's prefix (`H.base`) comes off.
 */
async function restoreRoute(req: Request): Promise<Request> {
  const original = req.headers.get(H.url);
  if (original !== null) return keepUpgrade(req, await withUrl(req, new URL(original)));
  const base = req.headers.get(H.base);
  if (base === null) return req;
  const url = new URL(req.url);
  if (!url.pathname.startsWith(base)) return req;
  url.pathname = url.pathname.slice(base.length) || "/";
  if (!url.pathname.startsWith("/")) url.pathname = `/${url.pathname}`;
  return keepUpgrade(req, await withUrl(req, url));
}

async function restoreScheme(req: Request): Promise<Request> {
  const proto = req.headers.get(H.proto);
  if (!proto) return req;
  const url = new URL(req.url);
  if (url.protocol === `${proto}:`) return req;
  url.protocol = `${proto}:`;
  return keepUpgrade(req, await withUrl(req, url));
}

/**
 * The Set-Cookie values of a response as one H.setCookie header (status 101 left as it is), and
 * its reason phrase as H.statusText if one is given that the status line does not carry as it is.
 */
function tunnelSetCookies(res: Response, reason?: string): Response {
  const cookies = res.status === 101 ? [] : (res.headers.getSetCookie?.() ?? []);
  const tunnelReason = reason !== undefined && !lineCarries(reason);
  if (!cookies.length && !tunnelReason) return res;
  const headers = new Headers();
  for (const [k, v] of res.headers) if (k !== "set-cookie") headers.append(k, v);
  if (cookies.length) headers.set(H.setCookie, cookies.map(encodeURIComponent).join(","));
  if (tunnelReason) headers.set(H.statusText, encodeURIComponent(reason));
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * What a browser sends with a page's request and drops from every Request a ServiceWorker builds
 * (besides `Cookie`), and the control header each travels in.
 */
const PAGE_HEADERS = {
  origin: H.origin,
  referer: H.referer,
  "sec-fetch-site": H.fetchSite,
  "sec-fetch-mode": H.fetchMode,
  "sec-fetch-dest": H.fetchDest,
};

/** The control headers a page's request keeps on its way to the shard that serves it. */
export const PAGE_CONTROL_HEADERS: string[] = [H.cookie, ...Object.values(PAGE_HEADERS)];

/**
 * A page's request, as the ServiceWorker's router passes it on: its control headers dropped, and,
 * from a ServiceWorker, the page's cookies (H.cookie) back in `cookie` and the answer's
 * Set-Cookie tunnelled out under H.setCookie (a browser drops both headers from every Request
 * and Response it builds). A project's Worker gets these.
 */
export async function servePageRequest(
  req: Request,
  fetch: (req: Request) => Promise<Response>,
): Promise<Response> {
  const cookie = req.headers.get(H.cookie);
  const extra: Record<string, string> = {};
  if (cookie) extra.cookie = cookie;
  for (const [name, control] of Object.entries(PAGE_HEADERS)) {
    const value = req.headers.get(control);
    if (value) extra[name] = value;
  }
  const stripped = stripControl(req);
  // Its signal aborts as workerd's does when the client goes away (`enable_request_signal`): the
  // transport's aborts when the page's fetch is abandoned.
  const inner = disconnectsWith(
    Object.keys(extra).length ? withHeaders(stripped, extra) : stripped,
    req.signal,
  );
  if (cookie === null) return fetch(inner);
  return tunnelSetCookies(await fetch(inner));
}

export function stripControl(req: Request, keep: string[] = []): Request {
  const headers = new Headers(req.headers);
  let changed = false;
  for (const h of Object.values(H))
    if (headers.has(h) && !keep.includes(h)) headers.delete(h), (changed = true);
  if (!changed) return req;
  return keepUpgrade(req, new Request(req, { headers })); // keeps the body in Firefox too (addHeaders)
}
