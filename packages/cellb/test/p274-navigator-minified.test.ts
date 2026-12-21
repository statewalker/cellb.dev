import { resolve } from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

// A site bundles CellB with a minifier (Vite's build), which renames functions: Worker code
// reading `navigator.constructor.name` must still read workerd's "Navigator".
describe("workerd's Navigator, as a host's minifier leaves it", () => {
  it("keeps its name", async () => {
    const out = await build({
      entryPoints: [resolve(import.meta.dirname, "../src/project/workers-navigator.ts")],
      bundle: true,
      minify: true,
      format: "esm",
      platform: "neutral",
      write: false,
    });
    const source = out.outputFiles[0].text;
    const m = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
    expect(m.Navigator.name).toBe("Navigator");
    expect(Object.prototype.toString.call(Object.create(m.Navigator.prototype))).toBe(
      "[object Navigator]",
    );
  });
});
