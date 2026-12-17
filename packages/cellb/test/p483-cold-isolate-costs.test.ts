// The costs each fresh realm paid on every start (statewalker/cellb.dev#483): the FSM explorer's
// engine on CellB in a tab started a new shard worker and new isolates at each restart, and in
// each one acorn parsed every loaded module and noble's SHA-256 hashed the app's assets in JS.
import { afterEach, describe, expect, it, vi } from "vitest";

const parsed = vi.hoisted(() => ({ count: 0 }));
vi.mock("acorn", async (actual) => {
  const acorn = await actual<typeof import("acorn")>();
  return {
    ...acorn,
    parse: (...args: Parameters<typeof acorn.parse>) => {
      parsed.count++;
      return acorn.parse(...args);
    },
  };
});

const { routeDynamicImports } = await import("../src/bindings/module-registry.js");
const { createAssets } = await import("../src/bindings/assets.js");

describe("a loaded module's dynamic imports (#483)", () => {
  afterEach(() => {
    parsed.count = 0;
  });

  it("are not looked for by a parse in a module that cannot call import()", () => {
    const source = [
      'import { DurableObject } from "cloudflare:workers";',
      'export * from "./process.js";',
      "// import is a word here, and so is important(); neither is a call",
      'export const imports = "import";',
    ].join("\n");
    expect(routeDynamicImports(source, "shim.js")).toBeUndefined();
    expect(parsed.count).toBe(0);
  });

  it("are routed wherever an import() call may be, a comment or a line break before its `(`", () => {
    for (const call of [
      "import(spec)",
      "import (spec)",
      "import\n(spec)",
      "import /* c */ (spec)",
    ]) {
      const out = routeDynamicImports(`export const load = (spec) => ${call};`, "main.js");
      expect(out, call).toContain("__cellbImportFrom");
      expect(out, call).toContain('"main.js"');
    }
    expect(parsed.count).toBe(4);
  });

  it("leaves a relative literal import() to the bundler, after a parse", () => {
    expect(routeDynamicImports('export const x = () => import("./x.js");', "a.js")).toBeUndefined();
    expect(parsed.count).toBe(1);
  });
});

describe("an asset's ETag (#483)", () => {
  const big = new Uint8Array(new ArrayBuffer(1 << 20)).map((_, i) => i * 31);
  const hex = async (bytes: Uint8Array<ArrayBuffer>) =>
    [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  const get = (path: string, headers: HeadersInit = {}) =>
    new Request(`http://x${path}`, { headers });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("is the file's SHA-256, computed by WebCrypto, once per file", async () => {
    const digest = vi.spyOn(crypto.subtle, "digest");
    const assets = createAssets(new Map([["/main.js", big]]), {}, false);
    const first = await assets.route(get("/main.js"));
    expect(first?.headers.get("etag")).toBe(`"${await hex(big)}"`);
    const calls = digest.mock.calls.length - 1; // less the test's own
    expect(calls).toBe(1);
    const again = await assets.route(get("/main.js", { "if-none-match": `"${await hex(big)}"` }));
    expect(again?.status).toBe(304);
    expect(digest.mock.calls.length - 2).toBe(1);
  });

  it("is the same SHA-256 where there is no WebCrypto (a page served over plain HTTP)", async () => {
    const expected = `"${await hex(big)}"`;
    vi.stubGlobal("crypto", {});
    const assets = createAssets(new Map([["/main.js", big]]), {}, false);
    expect((await assets.route(get("/main.js")))?.headers.get("etag")).toBe(expected);
  });
});
