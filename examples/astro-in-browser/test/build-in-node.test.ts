import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { transform } from "@astrojs/compiler-rs";
import { loadProject } from "@statewalker/cellb/node";
import { npmPackages } from "@statewalker/webrun-bundler";
import * as esbuild from "esbuild-wasm";
import { expect, it } from "vitest";
import { buildAstroApp } from "../src/builder/build.ts";
import { appFiles } from "./load-app.ts";

// The same build the browser runs (esbuild-wasm, packages from the npm registry, sources in a
// FilesApi), with the native build of Astro's compiler; its Worker then runs on cellb in Node.
it("builds the Astro app from its sources and serves it on cellb", async () => {
  const files = await appFiles();
  const built = await buildAstroApp({
    esbuild,
    transform: transform as never,
    files,
    root: "/app",
    packages: npmPackages(),
    log: (m) => console.log(m),
  });
  console.log(
    `built in ${built.ms} ms: ${(built.code.length / 1e6).toFixed(2)} MB, ${built.inputs.length} inputs`,
  );
  const dir = mkdtempSync(join(tmpdir(), "astro-in-browser-"));
  writeFileSync(join(dir, "worker.js"), built.code);
  for (const [path, bytes] of built.clientAssets) {
    mkdirSync(dirname(join(dir, "client", path)), { recursive: true });
    writeFileSync(join(dir, "client", path), bytes);
  }
  writeFileSync(
    join(dir, "wrangler.json"),
    JSON.stringify({
      name: "app",
      main: "worker.js",
      compatibility_date: "2026-02-24",
      compatibility_flags: ["nodejs_compat"],
      assets: { directory: "client", binding: "ASSETS" },
    }),
  );
  const { runtime, unsupported } = await loadProject(dir);
  try {
    expect(unsupported).toEqual([]);
    const get = (p: string) => runtime.fetch(new Request(`http://localhost${p}`));
    const home = await get("/");
    const html = await home.text();
    console.log(home.status, html.slice(0, 600));
    expect(home.status).toBe(200);
    expect(home.headers.get("x-built-in")).toBe("browser");
    expect(html).toContain("An Astro site built in this browser");
    expect(html).toContain("Cells in the browser");
    expect(html).toContain("linear-gradient"); // the Card's scoped style, inlined
    const post = await get("/posts/hello");
    expect(await post.text()).toContain("No Node.js was involved");
    const api = await (await get("/api/time")).json();
    expect(api.path).toBe("/api/time");
    expect((await get("/posts/nope")).status).toBe(302);
    // Astro's image route, there with no image endpoint configured (statewalker/cellb.dev#303):
    // its generic endpoint refuses a remote image from a domain the project does not allow
    // (no network involved), where the route used to be missing (the 404 page).
    const image = await get("/_image?href=https%3A%2F%2Fexample.com%2Fx.png&w=1&h=1&f=png");
    expect([image.status, await image.text()]).toEqual([403, "Forbidden"]);
    // A public/ image through <Image> (statewalker/cellb.dev#311): served at the URL it writes.
    const src = html
      .match(/<img[^>]*\ssrc="([^"]+)"/)?.[1]
      ?.replaceAll("&#38;", "&")
      .replaceAll("&amp;", "&");
    console.log("img src", src);
    expect(src).toBeDefined();
    const img = await get(src as string);
    expect(img.status).toBe(200);
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(
      new Uint8Array(readFileSync(join(import.meta.dirname, "../app/public/dot.png"))),
    );
    // An imported image (statewalker/cellb.dev#319): emitted under /_astro/ with its size, and
    // <Image> points straight at it (not at /_image, whose endpoint would fetch its own origin).
    const tag = html.match(/<img[^>]*id="cell"[^>]*>/)?.[0] ?? "";
    const cellSrc = tag.match(/\ssrc="([^"]+)"/)?.[1] ?? "";
    expect(cellSrc).toMatch(/^\/_astro\/cell\.[0-9a-f]+\.png$/);
    expect(tag).toContain('width="6"');
    expect(tag).toContain('height="3"');
    const cell = await get(cellSrc);
    expect(cell.status).toBe(200);
    expect(new Uint8Array(await cell.arrayBuffer())).toEqual(
      new Uint8Array(readFileSync(join(import.meta.dirname, "../app/src/assets/cell.png"))),
    );
  } finally {
    await runtime.close();
  }
});
