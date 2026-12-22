// An `import()` the bundler leaves to run time (a computed specifier) resolves as workerd's
// does (statewalker/cellb.dev#557): the built-in modules workerd registers for the compiled
// flags (api/node/node.h), and a built project (`cellb build`, a bundle for a browser realm) run
// on Node answering as workerd serve does (conformance/projects/modules-dynamic-import).
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildProject, loadProject } from "@statewalker/cellb/node";
import { describe, expect, test } from "vitest";
import { routeComputedImports } from "../src/bindings/module-registry.js";
import { compileCompatibilityFlags } from "../src/project/compatibility-flags.js";
import { registersBuiltinModule } from "../src/project/dynamic-import.js";

const PKG = resolve(import.meta.dirname, "..");

describe("the built-in modules workerd registers", () => {
  test("by the compiled flags, as api/node/node.h filters them", () => {
    // A new project without nodejs_compat: nodejs_compat_v2 stays on by date, node:fs needs
    // enable_nodejs_fs_module (implied by nodejs_compat alone).
    const v2 = compileCompatibilityFlags("2026-12-17", ["no_nodejs_compat"]);
    expect(registersBuiltinModule("node:fs", v2)).toBe(false);
    expect(registersBuiltinModule("node:fs/promises", v2)).toBe(true);
    expect(registersBuiltinModule("node:path", v2)).toBe(true);
    expect(registersBuiltinModule("node:sys", v2)).toBe(false);
    expect(registersBuiltinModule("node:nope", v2)).toBe(false);
    // An old date: the internal process module and the cloudflare: modules alone.
    const old = compileCompatibilityFlags("2022-01-01", []);
    expect(registersBuiltinModule("node:path", old)).toBe(false);
    expect(registersBuiltinModule("node:process", old)).toBe(true);
    expect(registersBuiltinModule("cloudflare:workers", old)).toBe(true);
    expect(registersBuiltinModule("cloudflare:nope", old)).toBe(false);
    // nodejs_als alone: node:async_hooks.
    const als = compileCompatibilityFlags("2022-01-01", ["nodejs_als"]);
    expect(registersBuiltinModule("node:async_hooks", als)).toBe(true);
    expect(registersBuiltinModule("node:buffer", als)).toBe(false);
  });
});

describe("routeComputedImports", () => {
  test("routes only the specifiers known when the code runs", () => {
    const source = [
      'import("./a.js");',
      "import(`./b.js`);",
      "import(name);",
      "import(`./${name}.js`);",
      'const s = "import(x)";',
    ].join("\n");
    expect(routeComputedImports(source, "f")).toBe(
      [
        'import("./a.js");',
        "import(`./b.js`);",
        "f(name);",
        "f(`./${name}.js`);",
        'const s = "import(x)";',
      ].join("\n"),
    );
    expect(routeComputedImports('import("./a.js");', "f")).toBeUndefined();
  });
});

describe("a built project run on Node", () => {
  test("answers a computed import() as workerd serve does", async () => {
    const dir = join(PKG, "conformance/projects/modules-dynamic-import");
    const out = mkdtempSync(join(tmpdir(), "cellb-p557-"));
    await buildProject(dir, out);
    const golden = JSON.parse(
      readFileSync(
        join(PKG, "conformance/golden-workerd-serve/modules-dynamic-import.json"),
        "utf8",
      ),
    );
    const project = await loadProject(out);
    try {
      for (const step of golden.transcript) {
        const path = step.request.replace(/^GET /, "");
        const res = await project.fetch(new Request(`http://localhost${path}`));
        expect(await res.json()).toEqual(step.body);
      }
    } finally {
      await project.close();
    }
  });
});
