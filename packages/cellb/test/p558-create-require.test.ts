// `createRequire()` of node:module makes workerd's `require()` (statewalker/cellb.dev#558):
// api/node/module.c++'s resolution and jsg's values for the compiled flags, in a Node bundle, a
// bundle for a browser realm and a site (conformance/projects/modules-create-require*).
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildProject, loadProject } from "@statewalker/cellb/node";
import { describe, expect, test } from "vitest";
import { publishBundleExports, requiredNamespace } from "../src/project/bundle-builtins.js";
import { compileCompatibilityFlags } from "../src/project/compatibility-flags.js";
import {
  namespaceView,
  type RequireHost,
  workerdCreateRequire,
} from "../src/project/workerd-require.js";

const PKG = resolve(import.meta.dirname, "..");

/** A Worker of one module, `index.js`, whose namespace is `main`, with node:path's `path`. */
function host(main: object, path: object, evaluating = false): RequireHost {
  return {
    modules: ["index.js"],
    module: () => ({ namespace: main, evaluating }),
    builtin: (spec) => {
      if (spec === "node:path") return path;
      throw new Error(`no ${spec}`);
    },
  };
}

const NEW = compileCompatibilityFlags("2026-12-17", []);
const LEGACY = compileCompatibilityFlags("2026-11-16", []);
const NAMESPACE = compileCompatibilityFlags("2026-11-16", [
  "require_returns_namespace",
  "no_nodejs_compat_v2",
]);

describe("workerd's require() under the new module registry", () => {
  const path = { default: { join: () => "" }, join: () => "" };
  const main = { default: "main", other: 1 };
  const require = workerdCreateRequire(NEW, host(main, path))("file:///bundle/index.js");

  test("resolves URLs against the path given", () => {
    expect(require("node:path")).toBe(path.default);
    // A Node.js built-in by its bare name (nodejs_compat_v2).
    expect(require("path")).toBe(path.default);
    // The bundle's namespace (an object a bundler made of it, as a namespace).
    const ns = require("./index.js?x#y") as Record<string, unknown>;
    expect(Object.prototype.toString.call(ns)).toBe("[object Module]");
    expect(Object.getPrototypeOf(ns)).toBe(null);
    expect(Object.isExtensible(ns)).toBe(false);
    expect(Object.keys(ns)).toEqual(["default", "other"]);
    expect(require("/bundle/index.js")).toBe(ns);
    expect(() => require("./missing.js")).toThrow(new Error("Module not found: ./missing.js"));
    expect(() => require("lodash")).toThrow(new Error("Module not found: lodash"));
    expect(() => require(Symbol("s"))).toThrow(TypeError);
  });

  test("refuses the module being evaluated", () => {
    const evaluating = workerdCreateRequire(NEW, host(main, path, true))("/bundle/index.js");
    expect(() => evaluating("./index.js")).toThrow(
      new Error("Circular dependency when resolving module: file:///bundle/index.js"),
    );
  });

  test("gives a module's default or module.exports where it says so", () => {
    const unwrap = workerdCreateRequire(
      NEW,
      host({ default: "d", __cjsUnwrapDefault: 1 }, path),
    )("/bundle/index.js");
    expect(unwrap("./index.js")).toBe("d");
    const cjs = workerdCreateRequire(NEW, host({ "module.exports": "m" }, path))("/bundle/x.js");
    expect(cjs("./index.js")).toBe("m");
  });

  test("is a function of no name made for each call", () => {
    const createRequire = workerdCreateRequire(NEW, host(main, path));
    const r = createRequire("file:///bundle/index.js");
    expect([r.name, r.length]).toEqual(["", 0]);
    expect(Object.getOwnPropertyNames(r).sort()).toEqual(["length", "name", "prototype"]);
    expect(createRequire("file:///bundle/index.js")).not.toBe(r);
  });
});

describe("workerd's require() under the legacy registry", () => {
  const path = { default: { join: () => "" }, join: () => "" };
  const create = (main: object, flags = LEGACY) => workerdCreateRequire(flags, host(main, path));

  test("resolves kj paths from the referrer's directory", () => {
    const require = create({ default: "main" })("file:///index.js");
    expect(require("./index.js")).toBe("main");
    expect(require("index.js")).toBe("main");
    expect(require("node:path")).toBe(path.default);
    expect(require("/index.js")).toBe("main");
    expect(() => require("../index.js")).toThrow(new Error("Invalid specifier path: ../index.js"));
    expect(() => require("./missing.js")).toThrow(new Error('No such module "missing.js".'));
    // From the root itself, kj::Path::parse(), which takes no absolute path.
    expect(() => create({})("file:///")("/index.js")).toThrow(
      new Error("Invalid specifier path: /index.js"),
    );
    // From a directory: `..` climbs, a value is read as V8 describes it, up to a NUL.
    const nested = create({ default: "main" })("/a/b.js");
    expect(nested("../index.js")).toBe("main");
    expect(() => nested("./index.js")).toThrow(new Error('No such module "a/index.js".'));
    expect(() => nested({})).toThrow(new Error('No such module "a/[object Object]".'));
    expect(() => nested(Symbol("s"))).toThrow(new Error('No such module "a/Symbol(s)".'));
    expect(() => nested("./x\0y.js")).toThrow(new Error('No such module "a/x".'));
  });

  test("refuses a path it cannot take as a referrer", () => {
    expect(() => create({})("file:///x.js?q")).toThrow(
      new Error("The specifier must not have query string parameters or hash fragments."),
    );
    expect(() => create({})("file:////x.js")("./index.js")).toThrow(
      new Error("Invalid referrer path: /x.js"),
    );
  });

  test("gives a module's default, else a copy of its namespace", () => {
    const require = create({ named: 1 })("/index.js");
    const copy = require("./index.js") as Record<string, unknown>;
    expect(Object.getPrototypeOf(copy)).toBe(null);
    expect(Object.isExtensible(copy)).toBe(true);
    expect(copy.named).toBe(1);
    expect(require("./index.js")).toBe(copy);
    // `__cjsUnwrapDefault` only when `true`.
    expect(create({ default: "d", __cjsUnwrapDefault: 1 })("/index.js")("./index.js")).toBe("d");
  });

  test("gives the namespace without require_returns_default_export", () => {
    const ns = create({ default: "d" }, NAMESPACE)("/index.js")("./index.js");
    expect(Object.prototype.toString.call(ns)).toBe("[object Module]");
    expect((ns as { default: unknown }).default).toBe("d");
  });
});

describe("the namespaces a bundle has", () => {
  test("a view reads the bundler's live bindings", () => {
    let value = 1;
    const exports = {
      get b() {
        return value;
      },
      a: 0,
    };
    const view = namespaceView(exports) as Record<string, unknown>;
    expect(Object.keys(view)).toEqual(["a", "b"]);
    value = 2;
    expect(view.b).toBe(2);
    expect(Reflect.set(view, "b", 3)).toBe(false);
    expect(namespaceView(exports)).toBe(view);
  });

  test("esbuild's require() of an ES module or a CommonJS one", () => {
    const esm = Object.defineProperty({ x: 1 }, "__esModule", { value: true });
    expect(requiredNamespace(esm)).toBe(esm);
    const cjs = { join: () => "" };
    const ns = requiredNamespace(cjs) as Record<string, unknown>;
    expect(ns.default).toBe(cjs);
    expect(ns.join).toBe(cjs.join);
    expect(requiredNamespace(cjs)).toBe(ns);
  });

  test("a bundle publishes its exports while it is evaluated", () => {
    const text =
      'var a_default = 1;\nclass B {}\nexport {\n  B,\n  a_default as default,\n  B as "c d"\n};\n';
    const published = publishBundleExports(text) ?? "";
    expect(published).toContain('get "default"() { return a_default; }');
    expect(published).toContain('get "c d"() { return B; }');
    expect(published.endsWith("__cellbMain.evaluating = false;\n")).toBe(true);
    expect(publishBundleExports('export * from "x";\n')).toBeUndefined();
  });
});

describe("a built project run on Node", () => {
  for (const name of [
    "modules-create-require",
    "modules-create-require-legacy",
    "modules-create-require-namespace",
  ])
    test(`answers ${name} as workerd serve does`, async () => {
      const out = mkdtempSync(join(tmpdir(), "cellb-p558-"));
      await buildProject(join(PKG, "conformance/projects", name), out);
      const golden = JSON.parse(
        readFileSync(join(PKG, `conformance/golden-workerd-serve/${name}.json`), "utf8"),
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
    }, 60_000);
});
