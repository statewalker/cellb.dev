import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it, vi } from "vitest";
import * as assetsModule from "../src/bindings/assets.js";
import { createAssets } from "../src/bindings/assets.js";
import { createProjectRuntime } from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";

const enc = (s: string) => new TextEncoder().encode(s);
const files = new Map([
  ["/index.html", enc("root")],
  ["/docs/index.html", enc("docs")],
  ["/404.html", enc("missing")],
  ["/docs/404.html", enc("docs missing")],
]);
const get = (path: string, headers: HeadersInit = {}) =>
  new Request(`http://x${path}`, { headers });

// Behaviour beyond what celld's corpus pins down (assets-api covers the rest against celld).
describe("P08c static assets", () => {
  it("serves a nested index at dir/ (Cloudflare; celld 0.6.2–0.6.3 fall through here — a celld bug, docs/celld-compatibility.md)", async () => {
    const a = createAssets(files, {}, false);
    const r = (await a.route(get("/docs/")))!;
    expect([r.status, await r.text()]).toEqual([200, "docs"]);
  });

  it("single-page-application returns /index.html with 200 for a miss", async () => {
    const a = createAssets(files, { not_found_handling: "single-page-application" }, false);
    const r = (await a.route(get("/some/client/route")))!;
    expect([r.status, await r.text()]).toEqual([200, "root"]);
  });

  it("404-page uses the nearest 404.html; with a Worker only for navigation requests", async () => {
    const alone = createAssets(files, { not_found_handling: "404-page" }, false);
    const r = (await alone.route(get("/docs/nope")))!;
    expect([r.status, await r.text()]).toEqual([404, "docs missing"]);
    const withWorker = createAssets(files, { not_found_handling: "404-page" }, true);
    expect(await withWorker.route(get("/nope"))).toBeUndefined();
    const nav = (await withWorker.route(get("/nope", { "sec-fetch-mode": "navigate" })))!;
    expect([nav.status, await nav.text()]).toEqual([404, "missing"]);
  });

  it("run_worker_first: true sends every request to the Worker", async () => {
    expect(
      await createAssets(files, { run_worker_first: true }, true).route(get("/")),
    ).toBeUndefined();
  });

  it("force-trailing-slash: pages live at /x/ (celld 0.6.2–0.6.3 404 there — bug)", async () => {
    const f = new Map([...files, ["/about.html", enc("about")]]);
    const a = createAssets(f, { html_handling: "force-trailing-slash" }, false);
    const about = (await a.route(get("/about/")))!;
    expect([about.status, await about.text()]).toEqual([200, "about"]);
    const docs = (await a.route(get("/docs/")))!;
    expect([docs.status, await docs.text()]).toEqual([200, "docs"]);
    expect((await a.route(get("/about")))!.headers.get("location")).toBe("/about/");
  });

  it("drop-trailing-slash: /x/ redirects to /x (celld 0.6.2–0.6.3 404 — bug)", async () => {
    const f = new Map([...files, ["/about.html", enc("about")]]);
    const a = createAssets(f, { html_handling: "drop-trailing-slash" }, false);
    const r = (await a.route(get("/about/")))!;
    expect([r.status, r.headers.get("location")]).toEqual([307, "/about"]);
    expect((await a.route(get("/docs/")))!.headers.get("location")).toBe("/docs");
  });

  // workerd serve's router (src/rust/assets-router), beyond the conformance scenarios.
  it("a Range request gets the whole file, 200, and no Cache-Control (workerd)", async () => {
    const a = createAssets(files, {}, false);
    const r = (await a.route(get("/", { range: "bytes=1-2" })))!;
    expect([r.status, await r.text(), r.headers.get("cache-control")]).toEqual([200, "root", null]);
  });

  it("a method other than GET/HEAD on an asset is 405; a miss is an empty 404", async () => {
    const a = createAssets(files, {}, false);
    expect((await a.route(new Request("http://x/", { method: "POST" })))!.status).toBe(405);
    const miss = (await a.route(get("/nope")))!;
    expect([miss.status, miss.headers.get("content-type"), await miss.text()]).toEqual([
      404,
      null,
      "",
    ]);
  });

  it("the ASSETS binding ignores run_worker_first and answers a miss with an empty 404", async () => {
    const a = createAssets(files, { run_worker_first: true }, true);
    const r = await a.binding.fetch("http://x/");
    expect([r.status, await r.text()]).toEqual([200, "root"]);
    const miss = await a.binding.fetch("http://x/nope");
    expect([miss.status, await miss.text()]).toEqual([404, ""]);
  });

  it("_headers apply to redirects and 404s too, `! name` unsets", async () => {
    const f = new Map([
      ...files,
      ["/_headers", enc("/*\n  X-All: yes\n/docs/*\n  ! X-All\n  X-Docs: :splat\n")],
      ["/_redirects", enc("/old / 301\n")],
    ]);
    const a = createAssets(f, {}, false);
    const old = (await a.route(get("/old")))!;
    expect([old.status, old.headers.get("location"), old.headers.get("x-all")]).toEqual([
      301,
      "/",
      "yes",
    ]);
    expect((await a.route(get("/nope")))!.headers.get("x-all")).toBe("yes");
    const docs = (await a.route(get("/docs/")))!;
    expect([docs.headers.get("x-all"), docs.headers.get("x-docs")]).toEqual([null, ""]);
    expect((await a.route(get("/_headers")))!.status).toBe(404);
  });

  it(".assetsignore hides files (and itself)", async () => {
    const f = new Map([
      ...files,
      ["/.assetsignore", enc("secret/\n*.bak\n")],
      ["/secret/a.txt", enc("s")],
      ["/x.bak", enc("b")],
    ]);
    const a = createAssets(f, {}, false);
    for (const p of ["/secret/a.txt", "/x.bak", "/.assetsignore"])
      expect((await a.route(get(p)))!.status, p).toBe(404);
  });

  it("base_path serves the directory below it", async () => {
    const a = createAssets(files, { base_path: "/app" }, false);
    expect((await a.route(get("/app")))!.headers.get("location")).toBe("/app/");
    const r = (await a.route(get("/app/docs/")))!;
    expect([r.status, await r.text()]).toEqual([200, "docs"]);
    expect((await a.route(get("/docs/")))!.status).toBe(404);
  });

  it("run_worker_first rules: negations, and workerd's startup errors", async () => {
    const a = createAssets(files, { run_worker_first: ["/api/*", "!/api/docs/*"] }, true);
    expect(await a.route(get("/api/x"))).toBeUndefined();
    expect((await a.route(get("/api/docs/x")))!.status).toBe(404);
    expect(() => createAssets(files, { run_worker_first: ["!/x"] }, true)).toThrow(
      "Only negative `run_worker_first` rules were provided; must provide at least 1 non-negative rule",
    );
    expect(() => createAssets(files, { run_worker_first: ["api"] }, true)).toThrow(
      "Invalid routes in `run_worker_first`:\n'api': rules must start with '/' or '!/'",
    );
  });

  it("with static routing, not_found_handling answers before the Worker (no navigation needed)", async () => {
    const a = createAssets(
      files,
      { not_found_handling: "404-page", run_worker_first: ["/api/*"] },
      true,
    );
    const r = (await a.route(get("/nope")))!;
    expect([r.status, await r.text()]).toEqual([404, "missing"]);
  });

  it("If-None-Match matches a weak form of the ETag too", async () => {
    const a = createAssets(files, {}, false);
    const etag = (await a.route(get("/")))!.headers.get("etag")!;
    expect((await a.route(get("/", { "if-none-match": `W/${etag}` })))!.status).toBe(304);
  });

  it("config warnings go to the host's log as workerd serve's `service <name>-assets:`, not the console (statewalker/cellb.dev#512)", async () => {
    const log: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const p = createProjectRuntime(
        { name: "site", assets: { directory: "./public" } },
        { default: {} },
        {
          openSql: nodeSqliteOpener(),
          files: new MemFilesApi(),
          bindings: { assets: assetsModule },
          assetFiles: new Map([["/_redirects", enc("bogus\n")]]),
          log: (m) => log.push(m),
        },
      );
      await p.runtime.close();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    expect(log).toEqual([
      "service site-assets: Found 1 invalid redirect rule(s):\n  Expected exactly 2 or 3 whitespace-separated tokens. Got 1.\n    at _redirects:1 | bogus",
    ]);
  });
});
