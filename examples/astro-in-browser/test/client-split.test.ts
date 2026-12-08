// statewalker/cellb.dev#404: the client was one bundle of every island and renderer. EmDash
// 1.7.1's came to 25.6 MiB, over Workers' 25 MiB limit for an asset, and Wrangler refused the
// build. Each island and renderer is now an entry of its own; esbuild splits what they share
// (React) and what they import lazily into chunks, as Vite does for `astro build`.
import { writeText } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import * as esbuild from "esbuild-wasm";
import { describe, expect, it } from "vitest";
import { bundleClientEntries } from "../src/builder/client-split.js";

const SHARED_MARK = "shared-module-body-0123456789";
const LAZY_MARK = "lazy-module-body-9876543210";

async function project() {
  const files = new MemFilesApi();
  const put = (p: string, t: string) => writeText(files, `/app${p}`, t);
  await put("/package.json", JSON.stringify({ name: "app", type: "module" }));
  // A package both islands import: one copy, in a chunk.
  await put(
    "/node_modules/big/package.json",
    JSON.stringify({ name: "big", version: "1.0.0", type: "module", main: "index.js" }),
  );
  await put(
    "/node_modules/big/index.js",
    `export const big = ${JSON.stringify(SHARED_MARK + "x".repeat(20000))};`,
  );
  await put("/src/A.js", `import { big } from "big"; export default () => big.length;`);
  await put(
    "/src/B.js",
    `import { big } from "big";
     export default async () => (await import("./Lazy.js")).lazy + big.length;`,
  );
  await put("/src/Lazy.js", `export const lazy = ${JSON.stringify(LAZY_MARK)};`);
  return files;
}

describe("bundleClientEntries", () => {
  it("gives each entry its own module, with shared and lazy code in chunks under /_astro/", async () => {
    const files = await project();
    const out = await bundleClientEntries({
      esbuild,
      files,
      root: "/app",
      entries: [
        ["i0", `export { default } from "/src/A.js";`],
        ["i1", `export { default } from "/src/B.js";`],
      ],
      bundleOptions: { minify: false },
    });
    const text = (url: string) => new TextDecoder().decode(out.assets.get(url));

    // One module per entry, served under /_astro/, exporting the island as `default`.
    expect([...out.entryUrls.keys()].sort()).toEqual(["i0", "i1"]);
    for (const url of out.entryUrls.values()) {
      expect(url).toMatch(/^\/_astro\/[^/]+\.js$/);
      expect(out.assets.has(url)).toBe(true);
      expect(text(url)).toMatch(/export\s*\{[^}]*as default/);
    }
    // The shared package is in exactly one file, not in either entry; the lazy module too.
    const holding = (mark: string) => [...out.assets.keys()].filter((u) => text(u).includes(mark));
    expect(holding(SHARED_MARK)).toHaveLength(1);
    expect([...out.entryUrls.values()]).not.toContain(holding(SHARED_MARK)[0]);
    expect(holding(LAZY_MARK)).toHaveLength(1);
    expect([...out.entryUrls.values()]).not.toContain(holding(LAZY_MARK)[0]);

    // Every relative import of every file names a file that is served next to it.
    for (const url of out.assets.keys())
      for (const m of text(url).matchAll(/(?:from|import)\s*\(?\s*"(\.\/[^"]+)"/g))
        expect(out.assets.has(new URL(m[1], `http://x${url}`).pathname), `${url} → ${m[1]}`).toBe(
          true,
        );

    // The entries really run: load them from the files they import.
    const blobs = new Map<string, string>();
    const load = async (url: string): Promise<Record<string, unknown>> => {
      const code = text(url).replace(/"(\.\/[^"]+)"/g, (_, rel: string) => {
        const target = new URL(rel, `http://x${url}`).pathname;
        return JSON.stringify(`data:text/javascript,${encodeURIComponent(resolved(target))}`);
      });
      return import(`data:text/javascript,${encodeURIComponent(code)}`);
    };
    const resolved = (url: string): string => {
      // Chunks import nothing relative in this project but each other; inline them recursively.
      if (!blobs.has(url))
        blobs.set(
          url,
          text(url).replace(/"(\.\/[^"]+)"/g, (_, rel: string) =>
            JSON.stringify(
              `data:text/javascript,${encodeURIComponent(resolved(new URL(rel, `http://x${url}`).pathname))}`,
            ),
          ),
        );
      return blobs.get(url) as string;
    };
    const a = (await load(out.entryUrls.get("i0") as string)).default as () => number;
    const b = (await load(out.entryUrls.get("i1") as string)).default as () => Promise<string>;
    expect(a()).toBe(SHARED_MARK.length + 20000);
    expect(await b()).toBe(`${LAZY_MARK}${SHARED_MARK.length + 20000}`);
  });

  it("refuses a file over the asset limit, naming it", async () => {
    const files = await project();
    await expect(
      bundleClientEntries({
        esbuild,
        files,
        root: "/app",
        entries: [["i0", `export { default } from "/src/A.js";`]],
        bundleOptions: { minify: false },
        maxAssetBytes: 1000,
      }),
    ).rejects.toThrow(/over the 1000-byte limit/);
  });
});
