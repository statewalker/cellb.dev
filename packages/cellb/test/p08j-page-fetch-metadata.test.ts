import { describe, expect, it } from "vitest";
import { servePageRequest } from "../src/transport/cells-http.js";
import { H } from "../src/transport/cells-link.js";

// A browser sends `Sec-Fetch-Mode`/`Sec-Fetch-Dest` with every request to a secure origin, so
// `workerd serve` sees them (its assets router answers a navigation with `not_found_handling`,
// statewalker/cellb.dev#510). A ServiceWorker's request hides them and a rebuilt Request drops
// them: the ServiceWorker sends the request's mode and destination as control headers, and the
// page's runtime gives them back to the Worker under their own names.
describe("P08j fetch metadata through a ServiceWorker's ingress", () => {
  const seen = async (headers: Record<string, string>) => {
    let got: Headers | undefined;
    await servePageRequest(new Request("http://site/x", { headers }), async (inner) => {
      got = inner.headers;
      return new Response("ok");
    });
    return got as Headers;
  };

  it("restores Sec-Fetch-Mode and Sec-Fetch-Dest, without the control headers", async () => {
    const h = await seen({ [H.fetchMode]: "navigate", [H.fetchDest]: "document", accept: "*/*" });
    expect([h.get("sec-fetch-mode"), h.get("sec-fetch-dest"), h.get("accept")]).toEqual([
      "navigate",
      "document",
      "*/*",
    ]);
    expect(h.has(H.fetchMode) || h.has(H.fetchDest)).toBe(false);
  });

  it("restores Origin, Referer and Sec-Fetch-Site (statewalker/cellb.dev#654)", async () => {
    const h = await seen({
      [H.origin]: "http://site",
      [H.referer]: "http://site/page",
      [H.fetchSite]: "same-origin",
    });
    expect([h.get("origin"), h.get("referer"), h.get("sec-fetch-site")]).toEqual([
      "http://site",
      "http://site/page",
      "same-origin",
    ]);
    expect([...h.keys()].filter((k) => k.startsWith("x-cellb"))).toEqual([]);
  });

  it("with the page's cookies too", async () => {
    const h = await seen({ [H.fetchMode]: "cors", [H.fetchDest]: "empty", [H.cookie]: "a=1" });
    expect([h.get("sec-fetch-mode"), h.get("sec-fetch-dest"), h.get("cookie")]).toEqual([
      "cors",
      "empty",
      "a=1",
    ]);
  });
});
