import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as nodeOs from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import * as esbuild from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as os from "../src/node-compat/os.js";
import { buildProject } from "../src/project/build.js";
import { bundleCompiler } from "../src/project/bundle-compiler.js";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "p652-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The Worker's bundle that `cellb build` writes for a project of `source` and `config`. */
async function built(source: string, config: object = {}): Promise<string> {
  writeFileSync(join(dir, "index.js"), source);
  writeFileSync(
    join(dir, "wrangler.json"),
    JSON.stringify({
      name: "p652",
      main: "index.js",
      compatibility_date: "2026-03-24",
      compatibility_flags: ["nodejs_compat"],
      ...config,
    }),
  );
  const out = join(dir, "out");
  await buildProject(dir, out);
  return readFileSync(join(out, "worker.js"), "utf8");
}

describe("P652 node:os in a browser bundle", () => {
  // `Object.keys(await import("node:os"))` on workerd 1.20261217.1.
  const WORKERD_EXPORTS =
    "EOL arch availableParallelism constants cpus default devNull endianness freemem getPriority " +
    "homedir hostname loadavg machine networkInterfaces platform release setPriority tmpdir " +
    "totalmem type uptime userInfo version";

  it("has every export workerd's has, named and on the default export", async () => {
    const names = WORKERD_EXPORTS.split(" ");
    expect(Object.keys(os).sort()).toEqual([...names].sort());
    expect(Object.keys(os.default).sort()).toEqual(names.filter((n) => n !== "default").sort());
    const code = await built(
      `import { ${names.filter((n) => n !== "default").join(", ")} } from "node:os";
      export default { fetch: () => Response.json([EOL, constants.signals, ${names.filter((n) => !["default", "EOL", "constants", "devNull"].includes(n)).join(", ")}, devNull].length) };`,
    );
    expect(code).toContain("SIGTERM");
  });

  it.runIf(process.platform === "linux")("its constants are Linux's, as workerd's are", () => {
    const { signals, priority, dlopen } = os.constants;
    expect({ signals, priority }).toEqual({
      signals: { ...nodeOs.constants.signals },
      priority: { ...nodeOs.constants.priority },
    });
    expect(dlopen.RTLD_NOW).toBe(2);
    expect(os.constants.errno.ENOENT).toBe(2);
  });
});

describe("P653 keep_names in a browser bundle", () => {
  const PAGE = `function page() { const inner = () => 1; return inner(); }
    export default { fetch: () => new Response("<script>(" + page + ")()</script>") };`;
  /** The source of `page()` in the bundle: what the Worker sends to the browser. */
  const pageSource = (code: string) => code.slice(code.indexOf("function page()")).split("}")[0];

  it("false: a function the Worker sends to a page calls no helper", async () => {
    expect(pageSource(await built(PAGE, { keep_names: false }))).not.toContain("__name");
  });

  it("by default names are kept, as wrangler does", async () => {
    expect(pageSource(await built(PAGE))).toContain("__name");
    expect(pageSource(await built(PAGE, { keep_names: true }))).toContain("__name");
  });

  it("the in-browser compiler reads it too", async () => {
    const compiled = async (keep_names?: boolean) => {
      const files = new MemFilesApi();
      await files.write("/index.js", [new TextEncoder().encode(PAGE)]);
      const { code } = await bundleCompiler({ esbuild }).compile({
        files,
        config: { name: "p653", main: "index.js", keep_names },
        nodeCompat: false,
      });
      return pageSource((code as { bundle: string }).bundle);
    };
    expect(await compiled(false)).not.toContain("__name");
    expect(await compiled()).toContain("__name");
  });
});
