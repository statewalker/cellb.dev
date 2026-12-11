// The route table as a fragment host is given it (statewalker-root ADR
// 2026-11-21-route-table-and-discovery), and the HTTP link a service binding takes to a fragment
// placed on another host (#192). Shared by the Node host and the browser's shard workers.
//
// The engine routes no URL path (statewalker/cellb.dev#447): a route names the other host's link
// endpoint, a URL the embedder chose (where that host mounts `serveLink`, or a gateway's URL for
// it), and the fragment a call is for travels in a header.
import { H, type Send } from "../transport/cells-link.js";

/** Where a fragment is served: here, or behind another host's link endpoint `url:<endpoint>`. */
export interface FragmentRoute {
  readonly host: "local" | `url:${string}`;
}

/** The route table: unlisted fragments are local. A function is asked at each call. */
export type FragmentRoutes =
  | Readonly<Record<string, FragmentRoute>>
  | ((id: string) => FragmentRoute | undefined);

/** Where `id` is served, by `routes`: "local" when unlisted. */
export function hostOf(routes: FragmentRoutes | undefined, id: string): FragmentRoute["host"] {
  const route = typeof routes === "function" ? routes(id) : routes?.[id];
  return route?.host ?? "local";
}

/** The link endpoint of a `url:` host, as given; undefined for anything else. */
export function linkEndpoint(host: string): string | undefined {
  return host.startsWith("url:") ? host.slice(4) : undefined;
}

/**
 * A link to fragment `id` behind `endpoint`: each request of a service call is sent there, its
 * headers and body as they are, naming the fragment in `H.fragment`.
 */
export function linkTo(
  endpoint: string,
  id: string,
  send: (req: Request) => Promise<Response>,
): Send {
  return (req) => {
    const headers = new Headers(req.headers);
    headers.set(H.fragment, id);
    return send(
      new Request(endpoint, {
        method: req.method,
        headers,
        body: req.body,
        signal: null,
        ...(req.body ? { duplex: "half" } : {}),
      } as RequestInit),
    );
  };
}

/** The fragment a link request is for (`H.fragment`), or undefined. */
export const linkTarget = (req: Request): string | undefined =>
  req.headers.get(H.fragment) ?? undefined;
