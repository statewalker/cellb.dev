import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";

// Worker code's global fetch() in a tab, with the request behaviours workerd gates by
// compatibility flag (statewalker/cellb.dev#274): every method kj knows upper-cased
// (`upper_case_all_http_methods`), the headers a `cache` mode adds (`cache_option_enabled`), and
// `redirect: "error"` refused with workerd's error when a redirect comes back
// (`fetch_redirect_error`). A tab's fetch() gives an opaque redirect for `redirect: "manual"`,
// and sends a cache mode's headers cross-origin with no CORS preflight only as its own
// "no-store" adds them: the paths the scenarios, which `workerd serve` cannot record against a
// local server, do not reach. The server, another origin, tells what each request carried.
const WORKER = `
const describe = (e) => ({ name: e?.name, message: e?.message });
export default {
  async fetch(req) {
    const u = new URL(req.url);
    const t = u.searchParams.get("t");
    try {
      if (u.pathname === "/redirect-error") {
        const r = await fetch(t + "to", { redirect: "error" });
        return Response.json({ status: r.status });
      }
      if (u.pathname === "/follow") {
        const r = await fetch(t + "to");
        return Response.json({ status: r.status, redirected: r.redirected, body: await r.json() });
      }
      if (u.pathname === "/cache") {
        const out = {};
        for (const cache of ["no-store", "no-cache"]) {
          out[cache] = await (await fetch(t + "echo", { cache })).json();
        }
        return Response.json(out);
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
  // Another origin than the page's: it allows any origin, and answers a preflight.
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    res.setHeader("access-control-allow-origin", "*");
    if (req.method === "OPTIONS") {
      seen.push(`OPTIONS ${path} ${req.headers["access-control-request-method"]}`);
      res.setHeader("access-control-allow-methods", "*");
      res.setHeader("access-control-allow-headers", "*");
      res.writeHead(204).end();
      return;
    }
    seen.push(`${req.method} ${path}`);
    if (path === "/rf/to") {
      res.writeHead(302, { location: "/rf/echo" }).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        method: req.method,
        cacheControl: req.headers["cache-control"] ?? null,
        pragma: req.headers.pragma ?? null,
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/rf/`;
    await page.goto("/load-project/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const paths = ["/redirect-error", "/follow", "/cache", "/cache-kept", "/patch", "/connect"];
    const r = await page.evaluate((a) => (window as any).__loadProject(a), {
      sources: SOURCES,
      compile: "site",
      data: `rf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      runs: [paths.map((p) => `${p}?t=${encodeURIComponent(base)}`)],
      network: { allow: ["public", "private", "local"] },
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
    expect(follow).toEqual({
      status: 200,
      redirected: true,
      body: { method: "GET", cacheControl: null, pragma: null },
    });
    const noCache = { method: "GET", cacheControl: "no-cache", pragma: "no-cache" };
    expect(cache).toEqual({ "no-store": noCache, "no-cache": noCache });
    expect(cacheKept).toEqual({ method: "GET", cacheControl: "max-age=5", pragma: "no-cache" });
    expect(patch).toEqual({ method: "PATCH", cacheControl: null, pragma: null });
    expect(connect).toEqual({
      thrown: { name: "TypeError", message: "Invalid HTTP method string: connect" },
    });
    // The refused redirect is not followed, a cache mode needs no preflight (Worker code's own
    // Cache-Control, and PATCH, do: the browser's rules), and CONNECT never leaves the tab.
    expect(seen).toEqual([
      "GET /rf/to",
      "GET /rf/to",
      "GET /rf/echo",
      "GET /rf/echo",
      "GET /rf/echo",
      "OPTIONS /rf/echo GET",
      "GET /rf/echo",
      "OPTIONS /rf/echo PATCH",
      "PATCH /rf/echo",
    ]);
  } finally {
    server.close();
  }
});

// Pinned (docs/gaps.md): a nodejs_compat project's browser bundle lowers async generators to
// esbuild's plain objects (browser-bundle.ts, so that AsyncLocalStorage stores survive their
// awaits), so one read as a body's text (no_fetch_iterable_type_support) is `[object Object]`.
// workerd reads it as `[object AsyncGenerator]`, as a site (lower-await.ts keeps them native)
// and Node do; read as a stream, the flag's default, it is the same everywhere.
const ASYNC_GENERATOR_TEXT: [string, string][] = [
  [
    "/wrangler.jsonc",
    JSON.stringify({
      name: "async-generator-text",
      main: "src/index.js",
      compatibility_date: "2026-12-17",
      compatibility_flags: ["no_fetch_iterable_type_support"],
    }),
  ],
  [
    "/src/index.js",
    `export default {
      async fetch() {
        const gen = (async function* () { yield "a"; })();
        return Response.json({ text: await new Response(gen).text(), tag: Object.prototype.toString.call(gen) });
      },
    };`,
  ],
].map(([p, t]) => [p, Buffer.from(t).toString("base64")]);

test("a bundled project's async generator, read as a body's text, is workerd's", async ({
  page,
}) => {
  test.fail(
    true,
    "a nodejs_compat bundle lowers async generators to plain objects: `[object Object]` (docs/gaps.md)",
  );
  await page.goto("/load-project/");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const r = await page.evaluate((a) => (window as any).__loadProject(a), {
    sources: ASYNC_GENERATOR_TEXT,
    compile: "bundle",
    data: `ag-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    runs: [["/"]],
  });
  expect(r.ok, r.error).toBe(true);
  const body = JSON.parse((r.out[0] as { body: string }[])[0].body);
  expect(body).toEqual({
    text: "[object AsyncGenerator]",
    tag: "[object AsyncGenerator]",
  });
});
