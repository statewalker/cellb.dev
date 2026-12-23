/**
 * Where a page's request comes from, as the browser says on the wire (statewalker/cellb.dev#654):
 * `Origin`, `Referer` and `Sec-Fetch-Site`. A Worker that refuses cross-site writes by them must
 * accept its own page's.
 *
 * The browser adds them to a page's fetch after the ServiceWorker, which sees none. It runs for
 * same-origin pages only, so such a request is same-origin. A navigation can come from any site:
 * its `Origin` (on a form's POST) is already on the request a ServiceWorker sees, and it alone
 * says where the navigation comes from. `referrer` does not: after another site's redirect it
 * still names this origin, where the browser sends `Origin: null`.
 */
import { H } from "../transport/cells-link.js";

/** The control headers that carry `req`'s source, for a ServiceWorker of the origin `own`. */
export function pageSourceHeaders(
  req: Pick<Request, "method" | "mode" | "referrer" | "headers">,
  own: string,
): [string, string][] {
  const out: [string, string][] = [];
  const sent = req.headers.get("origin");
  const samePage = req.mode !== "navigate";
  const write = req.method !== "GET" && req.method !== "HEAD";
  const origin = sent ?? (samePage && write ? own : null);
  if (origin !== null) out.push([H.origin, origin]);
  if (samePage || origin === own) out.push([H.fetchSite, "same-origin"]);
  // "" for none, "about:client" for a request that names no referrer of its own.
  if (/^https?:/.test(req.referrer)) out.push([H.referer, req.referrer]);
  return out;
}
