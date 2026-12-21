import { expect, test } from "@playwright/test";

// Worker code's global fetch() in a tab, with the request behaviours workerd gates by
// compatibility flag (statewalker/cellb.dev#274): every method kj knows upper-cased
// (`upper_case_all_http_methods`), the headers a `cache` mode adds (`cache_option_enabled`), and
// `redirect: "error"` refused with workerd's error when a redirect comes back
// (`fetch_redirect_error`). A tab's fetch() gives an opaque redirect for `redirect: "manual"`,
// so this is the path the scenarios, which `workerd serve` cannot record against a local
// server, do not reach. The page answers /rf/ itself (page.route): what the request carried.
const WORKER = `
const describe = (e) => ({ name: e?.name, message: e?.message });
export default {
  async fetch(req) {
    const u = new URL(req.url);
    const t = new URL("/rf/", u.searchParams.get("t")).href;
    try {
      if (u.pathname === "/redirect-error") {
        const r = await fetch(t + "to", { redirect: "error" });
        return Response.json({ status: r.status });
      }
      if (u.pathname === "/follow") {
        const r = await fetch(t + "to");
        return Response.json({ status: r.status, redirected: r.redirected, path: new URL(r.url).pathname });
      }
      if (u.pathname === "/cache") {
        const r = await fetch(t + "echo", { cache: "no-store" });
        return Response.json(await r.json());
      }
      if (u.pathname === "/cache-kept") {
        const r = await fetch(t + "echo", { cache: "no-cache", headers: { "cache-control": "max-age=5" } });
        return Response.json(await r.json());
      }
      if (u.pathname === "/patch") {
        const r = await fetch(t + "echo", { method: "patch" });
        return Response.json(await r.json());
      }
      if (u.pathname === "/connect") {
        const r = await fetch(t + "echo", { method: "connect" });
        return Response.json({ status: r.status });
      }
    } catch (e) {
      return Response.json({ thrown: describe(e) });
    }
    return new Response("?", { status: 404 });
  },
};
`;
const SOURCES: [string, string][] = [
  [
    "/wrangler.jsonc",
    JSON.stringify({
      name: "request-flags",
      main: "src/index.js",
      compatibility_date: "2026-12-17",
      compatibility_flags: ["fetch_redirect_error"],
    }),
  ],
  ["/src/index.js", WORKER],
].map(([p, t]) => [p, Buffer.from(t).toString("base64")]);

test("a tab's fetch() sends and refuses requests as workerd's", async ({ page }) => {
  const seen: string[] = [];
  await page.context().route("**/rf/**", (route) => {
    const r = route.request();
    const path = new URL(r.url()).pathname;
    seen.push(`${r.method()} ${path}`);
    if (path === "/rf/to") {
      return route.fulfill({ status: 302, headers: { location: "/rf/echo" } });
    }
    const headers = r.headers();
    return route.fulfill({
      json: {
        method: r.method(),
        cacheControl: headers["cache-control"] ?? null,
        pragma: headers.pragma ?? null,
      },
    });
  });
  await page.goto("/load-project/");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const self = encodeURIComponent(new URL("/", page.url()).href);
  const paths = ["/redirect-error", "/follow", "/cache", "/cache-kept", "/patch", "/connect"];
  const r = await page.evaluate((a) => (window as any).__loadProject(a), {
    sources: SOURCES,
    compile: "site",
    data: `rf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    runs: [paths.map((p) => `${p}?t=${self}`)],
    network: { allow: ["public", "private"] },
  });
  expect(r.ok, r.error).toBe(true);
  const [redirectError, follow, cache, cacheKept, patch, connect] = (
    r.out[0] as { body: string }[]
  ).map((x) => JSON.parse(x.body));
  expect(redirectError).toEqual({
    thrown: {
      name: "TypeError",
      message: 'Received a redirect response with redirect mode set to "error".',
    },
  });
  expect(follow).toEqual({ status: 200, redirected: true, path: "/rf/echo" });
  expect(cache).toEqual({ method: "GET", cacheControl: "no-cache", pragma: "no-cache" });
  expect(cacheKept).toEqual({ method: "GET", cacheControl: "max-age=5", pragma: "no-cache" });
  expect(patch).toEqual({ method: "PATCH", cacheControl: null, pragma: null });
  expect(connect).toEqual({
    thrown: { name: "TypeError", message: "Invalid HTTP method string: connect" },
  });
  // The refused redirect is not followed and CONNECT never leaves the tab. (The request the
  // followed redirect makes reaches the dev server, not the route: Playwright routes no request
  // a fulfilled redirect leads to.)
  expect(seen).toEqual([
    "GET /rf/to",
    "GET /rf/to",
    "GET /rf/echo",
    "GET /rf/echo",
    "PATCH /rf/echo",
  ]);
});
