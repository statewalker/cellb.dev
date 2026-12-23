import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadProject } from "../src/node.js";
import { buildProject } from "../src/project/build.js";

// `wrangler deploy` does not upload the files `.assetsignore` lists, so `cellb build` does not
// write them to a folder any static host serves (statewalker/cellb.dev#656).
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "p656-"));
  const files = {
    "wrangler.json": JSON.stringify({
      name: "p656",
      compatibility_date: "2026-03-24",
      assets: { directory: "public" },
    }),
    // What the Cloudflare Vite plugin writes, and more. Wrangler ignores the patterns' case.
    "public/.assetsignore": "wrangler.json\n.dev.vars\nprivate/\n*.MAP\n!keep.map\n_headers\n",
    "public/wrangler.json": "{}",
    "public/.dev.vars": "SECRET=1",
    "public/private/a.txt": "private",
    "public/app.js.map": "{}",
    "public/keep.map": "kept",
    "public/_headers": "/*\n  x-rule: yes\n",
    "public/index.html": "home",
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("P656 .assetsignore", () => {
  /** What the project in `from` answers for each of its assets. */
  const answers = async (from: string) => {
    const project = await loadProject(from, { data: mkdtempSync(join(dir, "data-")) });
    try {
      const out: Record<string, unknown> = {};
      for (const path of ["/", "/keep.map", "/wrangler.json", "/private/a.txt", "/.assetsignore"]) {
        const res = await project.fetch(new Request(`http://x${path}`));
        out[path] = [res.status, res.headers.get("x-rule"), await res.text()];
      }
      return out;
    } finally {
      await project.close();
    }
  };

  it("cellb build leaves out what it lists, and the folder answers as the sources do", async () => {
    const out = join(dir, "out");
    const manifest = await buildProject(dir, out);
    expect(manifest.assets).toEqual(["/.assetsignore", "/_headers", "/index.html", "/keep.map"]);
    expect(Object.keys(manifest.modified ?? {})).toEqual(manifest.assets);
    expect(existsSync(join(out, "assets/private/a.txt"))).toBe(false);
    expect(existsSync(join(out, "assets/.dev.vars"))).toBe(false);

    const sources = await answers(dir);
    expect(sources["/"]).toEqual([200, "yes", "home"]);
    expect(sources["/keep.map"]).toEqual([200, "yes", "kept"]);
    expect(sources["/wrangler.json"]).toEqual([404, "yes", ""]);
    expect(await answers(out)).toEqual(sources);
  });
});
