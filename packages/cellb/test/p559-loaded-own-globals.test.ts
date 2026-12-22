import { describe, expect, it } from "vitest";
import { nodeModuleLoader } from "../src/project/node-project.js";

// Code a Worker Loader loads into its loader's realm (nodeModuleLoader, no worker thread) still
// has a `Cloudflare` of its own date and flags, and each of its modules its own `import.meta`,
// as workerd gives a loaded Worker (statewalker/cellb.dev#559; P09's `wd-loader-meta` covers the
// worker threads and the browsers).
const MAIN = `import { meta } from "./lib/other.js";
export default {
  fetch() {
    return Response.json({
      cf: String(Cloudflare),
      registry: Cloudflare.compatibilityFlags.new_module_registry,
      url: import.meta.url,
      main: import.meta.main,
      resolved: import.meta.resolve?.("./x.js"),
      other: meta.url,
      otherMain: meta.main,
      otherResolved: meta.resolve?.("./x.js"),
    });
  },
};`;

const load = (id: string, compatibilityDate: string) =>
  nodeModuleLoader(id, {
    compatibilityDate,
    mainModule: "main.js",
    modules: { "main.js": MAIN, "lib/other.js": "export const meta = import.meta;" },
  }) as Promise<{ default: { fetch(): Response } }>;

describe("a Worker loaded into its loader's realm", () => {
  it("has its own Cloudflare and its modules their own import.meta (new module registry)", async () => {
    const m = await load("p559-new", "2026-12-17");
    expect(await m.default.fetch().json()).toEqual({
      cf: "[object Cloudflare]",
      registry: true,
      url: "file:///bundle/main.js",
      main: true,
      resolved: "file:///bundle/x.js",
      other: "file:///bundle/lib/other.js",
      otherMain: false,
      otherResolved: "file:///bundle/lib/x.js",
    });
  });

  it("has workerd's Cloudflare and empty import.meta for an old date", async () => {
    const m = await load("p559-old", "2022-01-01");
    expect(await m.default.fetch().json()).toEqual({ cf: "[object Object]", registry: false });
  });
});
