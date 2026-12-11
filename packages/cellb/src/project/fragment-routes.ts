// The route table as a fragment host is given it (statewalker-root ADR
// 2026-11-21-route-table-and-discovery), and the HTTP link a service binding takes to a fragment
// placed on another host (#192). Shared by the Node host and the browser's shard workers.
import type { Send } from "../transport/cells-link.js";

/**
 * Where a fragment is served: here, on a peer (`/peers/{peerId}/fragments/{id}/…` through the
 * HTTPeers gateway), or at a host's URL (`<url>/fragments/{id}/…`).
 */
export interface FragmentRoute {
  readonly host: "local" | `peer:${string}` | `url:${string}`;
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

/**
 * The base URL of fragment `id` served at `host` (not "local"); undefined for a peer when there
 * is no gateway (`peers`, its origin).
 */
export function remoteBase(host: string, id: string, peers?: string): string | undefined {
  const at = `fragments/${encodeURIComponent(id)}/`;
  if (host.startsWith("url:")) {
    const base = host.slice(4);
    return new URL(at, base.endsWith("/") ? base : `${base}/`).href;
  }
  if (host.startsWith("peer:") && peers)
    return new URL(`/peers/${encodeURIComponent(host.slice(5))}/${at}`, peers).href;
  return undefined;
}

/** A link to `base`: each request of a service call is sent there, its headers and body as they are. */
export function linkTo(base: string, send: (req: Request) => Promise<Response>): Send {
  return (req) =>
    send(
      new Request(base, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: null,
        ...(req.body ? { duplex: "half" } : {}),
      } as RequestInit),
    );
}

/** The prefix app runtimes are reached under (statewalker/cellb.dev#443). */
export const RUNTIMES_PREFIX = "/runtimes/";

/**
 * The class a fragment host sends `/runtimes/<user>/<name>/…` to (statewalker/cellb.dev#443;
 * statewalker-root ADR 2026-12-11-app-runtimes-and-fragment-instances): the Durable Object binding
 * `binding` of the project hosted as fragment `fragment`. Only that class is reached there.
 */
export interface AppRuntimeRoute {
  /** The id of the fragment whose project holds the app-runtime class. */
  readonly fragment: string;
  /** Its Durable Object binding of the app-runtime class. */
  readonly binding: string;
}

/** One decoded name segment: not empty, no `/`, not `.` or `..`; undefined otherwise. */
function nameSegment(raw: string): string | undefined {
  let s: string;
  try {
    s = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  return s && s !== "." && s !== ".." && !s.includes("/") ? s : undefined;
}

/**
 * `<prefix><user>/<name>[/<path>]` → the app runtime's name `<user>/<name>` and the path
 * `/<path>` (`/` when there is none); undefined for any other path, or a name whose segments are
 * empty, `.`, `..`, hold an escaped `/` or a malformed escape. `prefix` ends with `/`.
 */
export function runtimePath(
  pathname: string,
  prefix: string = RUNTIMES_PREFIX,
): { name: string; path: string } | undefined {
  if (!pathname.startsWith(prefix)) return undefined;
  const parts = pathname.slice(prefix.length).split("/");
  if (parts.length < 2) return undefined;
  const user = nameSegment(parts[0]);
  const name = nameSegment(parts[1]);
  if (user === undefined || name === undefined) return undefined;
  return { name: `${user}/${name}`, path: `/${parts.slice(2).join("/")}` };
}
