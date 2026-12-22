import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { browserModuleLoader } from "../src/project/browser-modules.js";
import * as workersModule from "../src/project/cloudflare-workers.js";

// statewalker/cellb.dev#501: a bare import naming a module of the map links to that module, as
// workerd resolves it (against the importer's folder; at the map's root, the name itself). The
// browser loader makes a Blob URL per module; Node imports no Blob URL, so here each Blob becomes
// a data: URL of its text.
describe("browserModuleLoader links bare imports of the map", () => {
  const { Blob: RealBlob } = globalThis;
  const create = URL.createObjectURL;
  beforeEach(() => {
    class TextBlob {
      text: string;
      constructor(parts: string[]) {
        this.text = parts.join("");
      }
    }
    (globalThis as { Blob: unknown }).Blob = TextBlob;
    URL.createObjectURL = (b: unknown) =>
      `data:text/javascript;base64,${Buffer.from((b as TextBlob).text).toString("base64")}`;
  });
  afterEach(() => {
    globalThis.Blob = RealBlob;
    URL.createObjectURL = create;
  });

  it("from the map's root, and from a folder against that folder", async () => {
    const load = browserModuleLoader();
    const module = await load("bare", {
      compatibilityDate: "2026-01-01",
      mainModule: "main.js",
      modules: {
        "main.js":
          'import { kernel } from "@scope/kernel"; import { chunk } from "lib/use.js"; export const out = [kernel, chunk];',
        // as the devkit names a package entry: by its specifier, re-exporting its file beside it
        "@scope/kernel": 'export { kernel } from "./kernel.js";',
        "@scope/kernel.js": 'export const kernel = "kernel";',
        "lib/use.js": 'import { part } from "part.js"; export const chunk = `chunk+${part}`;',
        "lib/part.js": 'export const part = "part";',
      },
    } as never);
    expect((module as { out: string[] }).out).toEqual(["kernel", "chunk+part"]);
  });

  // a computed `import("cloudflare:workers")` gets the load's own module, as a literal one does
  it("a computed import of cloudflare:workers: the load's own env", async () => {
    (globalThis as { __cellsWorkersModule?: unknown }).__cellsWorkersModule = workersModule;
    const load = browserModuleLoader();
    const module = await load("computed", {
      compatibilityDate: "2026-01-01",
      mainModule: "main.js",
      env: { TAG: "loaded" },
      modules: {
        "main.js":
          'const s = ["cloudflare", "workers"].join(":"); const m = await import(s); export const out = [Object.keys(m.env), m.env.TAG];',
      },
    } as never);
    expect((module as { out: unknown }).out).toEqual([["TAG"], "loaded"]);
  });
});
