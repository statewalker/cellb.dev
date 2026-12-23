import { deserializeError } from "@statewalker/webrun-streams";
import { toAnotherNode } from "../core/handles.js";
import type { DurableObjectId } from "../core/id.js";
import type { ObjectEndpoint } from "../core/namespace.js";
import type { ValueCodec } from "../ports.js";
import { carryWebSocketHeaders } from "../ws/upgrade.js";
import { withStatusText } from "../ws/workers-fetch.js";

/** Control headers that mark internal requests on a cells-http link (see cells-http.ts). */
export const H = {
  kind: "x-cellb", // "describe" | "fetch" | "rpc" | "error" (response)
  binding: "x-cellb-binding",
  target: "x-cellb-target", // "name:<n>" | "id:<hex>"
  method: "x-cellb-method",
  proto: "x-cellb-proto", // original scheme (the HTTP/1.1 wire drops it)
  ws: "x-cellb-ws", // request: id under which the caller awaits a WebSocket port
  wsAccepted: "x-cellb-ws-accepted", // response: the port was handed over (control channel)
  upgrade: "x-cellb-upgrade", // `Upgrade` is hop-by-hop: dropped by the HTTP/1.1 wire, carried here
  wsProtocol: "x-cellb-ws-protocol", // `Sec-WebSocket-Protocol` is forbidden in browser Requests
  shard: "x-cellb-shard", // the shard that owns the target, as the sending shard computed it
  // A call between shards through a ServiceWorker goes to `http://cellb.internal/<project>/`
  // (the router's key for it): the url the caller asked for travels here.
  url: "x-cellb-url",
  // stripBase: the prefix the router keeps in the url (its key) for the Worker to cut off.
  base: "x-cellb-base",
  // Ingress from a browser (a ServiceWorker): `Cookie` is forbidden in browser Requests and
  // `Set-Cookie` in browser Responses, so the page's cookies travel here, and the Worker's
  // Set-Cookie values come back URI-encoded and comma-separated (browser-cookies.ts).
  cookie: "x-cellb-cookie",
  setCookie: "x-cellb-set-cookie",
  // …and its fetch metadata: a browser sends `Sec-Fetch-Mode`/`Sec-Fetch-Dest` on the wire (the
  // assets router reads them), but a ServiceWorker sees them as the request's `mode` and
  // `destination`, and a rebuilt Request drops them; they travel here.
  fetchMode: "x-cellb-sec-fetch-mode",
  fetchDest: "x-cellb-sec-fetch-dest",
  // …and where it comes from (page-source.ts): Workers refuse cross-site writes by these.
  fetchSite: "x-cellb-sec-fetch-site",
  origin: "x-cellb-origin",
  referer: "x-cellb-referer",
  // A call through a service binding (project/service-bindings.ts): the target's entrypoint
  // ("" for its default export), the binding's props (URI-encoded JSON), and a fetch's url (the
  // routers between shards and hosts rewrite the request's own url, and H.url with it).
  entrypoint: "x-cellb-entrypoint",
  props: "x-cellb-props",
  serviceUrl: "x-cellb-service-url",
  // A service fetch's answer: its status text, URI-encoded (an HTTP hop may drop a reason phrase,
  // or read it as UTF-8 or as Latin-1; it may hold any text, statewalker/cellb.dev#530).
  statusText: "x-cellb-status-text",
  // A call over a link between fragment hosts (statewalker/cellb.dev#447): the fragment it is for.
  // The link's URL is the other host's endpoint, whatever its path: the engine routes no path.
  fragment: "x-cellb-fragment",
} as const;

export type Send = (req: Request) => Promise<Response>;

/** A `send` that carries the scheme and turns `x-cellb: error` responses back into exceptions. */
export function postVia(send: Send): Send {
  return async (req) => {
    const res = await send(withScheme(req));
    if (res.headers.get(H.kind) === "error") throw deserializeError(await res.json());
    return res;
  };
}

/** Stub endpoint whose object lives behind `post` (another worker, tab or peer). */
export function httpEndpoint(
  post: Send,
  codec: ValueCodec,
  binding: string,
  className: string,
  id: DurableObjectId,
): ObjectEndpoint {
  // By name when the id came from one (only idFromName() sets `name`): keeps ctx.id.name
  // on the far side, which derives the same id with the same namespace key.
  const target = id.name !== undefined ? `name:${id.name}` : `id:${id}`;
  const base = { [H.binding]: binding, [H.target]: target };
  return {
    // Not the caller's abort signal: an aborted caller stops waiting (fetchThrough, as workerd's
    // Fetcher), and a local object's fetch() runs on (its answer discarded), so a remote one's too.
    fetch: (req) => {
      // `Cookie` does not survive a rebuilt Request in a browser: it travels as H.cookie.
      const cookie = req.headers.get("cookie");
      return post(
        addHeaders(
          req,
          { [H.kind]: "fetch", ...base, ...(cookie ? { [H.cookie]: cookie } : {}) },
          // The link frames the body as its transport does: the `transfer-encoding` a Fetcher's
          // request names for a stream (workers-fetch.ts) stays behind (undici refuses one).
          { detach: true, drop: ["transfer-encoding"] },
        ),
      ).then(restoreTunnelled);
    },
    async call(method, args) {
      const res = await post(
        control("rpc", { ...base, [H.method]: method }, codec.encode(toAnotherNode(args))),
      );
      return codec.decode(new Uint8Array(await res.arrayBuffer()));
    },
  };
}

export function control(kind: string, headers: Record<string, string>, body?: Uint8Array): Request {
  return new Request("http://cellb.internal/", {
    method: body ? "POST" : "GET",
    headers: { [H.kind]: kind, ...headers },
    body: body as BodyInit | undefined,
  });
}

/**
 * Re-creates a request with extra headers, streaming its body through. The request itself is the
 * source, not `body: req.body`: Firefox has no `Request.body`, so that would drop the body there.
 */
function addHeaders(
  req: Request,
  extra: Record<string, string>,
  opts: { detach?: boolean; drop?: readonly string[] } = {},
): Request {
  const headers = new Headers(req.headers);
  for (const name of opts.drop ?? []) headers.delete(name);
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return keepUpgrade(req, new Request(req, opts.detach ? { headers, signal: null } : { headers }));
}

/** Browsers drop the forbidden `Upgrade` header from every rebuilt Request: carry it over. */
export function keepUpgrade(from: Request, to: Request): Request {
  return carryWebSocketHeaders(from.headers, to);
}

export function withScheme(req: Request): Request {
  return addHeaders(req, { [H.proto]: new URL(req.url).protocol.replace(":", "") });
}

/**
 * The object's Set-Cookie back on its answer, from H.setCookie (`cellsHttpHandler` carries it so:
 * a browser drops `Set-Cookie` from every Response it builds), and its reason phrase from
 * H.statusText (one its status line would not carry as it is). The headers are replaced, not the
 * Response, so its body and status stay as they are.
 */
function restoreTunnelled(res: Response): Response {
  const tunnelled = res.headers.get(H.setCookie);
  const reason = res.headers.get(H.statusText);
  if (tunnelled === null && reason === null) return res;
  const headers = new Headers();
  for (const [k, v] of res.headers)
    if (k !== H.setCookie && k !== H.statusText) headers.append(k, v);
  if (tunnelled !== null)
    for (const c of tunnelled.split(","))
      if (c) headers.append("set-cookie", decodeURIComponent(c));
  Object.defineProperty(res, "headers", { value: headers, configurable: true, enumerable: true });
  return reason === null ? res : withStatusText(res, decodeURIComponent(reason));
}
