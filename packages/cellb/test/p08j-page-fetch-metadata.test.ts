import { describe, expect, it } from "vitest";
import { CellRouter } from "../src/router/cell-router.js";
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

  it("a public ingress' client cannot replace its own Origin with them", async () => {
    const router = new CellRouter({ shards: 1, bindings: {} });
    let got: Headers | undefined;
    const shard = (req: Request) =>
      servePageRequest(req, async (inner) => {
        got = inner.headers;
        return new Response("ok");
      });
    router.attach(0, shard, "tab");
    const site = { origin: "http://evil", "sec-fetch-site": "cross-site" };
    const forged = { [H.origin]: "http://site", [H.fetchSite]: "same-origin", [H.referer]: "x" };
    await router.ingress(new Request("http://site/x", { headers: { ...site, ...forged } }));
    expect([got?.get("origin"), got?.get("sec-fetch-site"), got?.get("referer")]).toEqual([
      "http://evil",
      "cross-site",
      null,
    ]);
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
