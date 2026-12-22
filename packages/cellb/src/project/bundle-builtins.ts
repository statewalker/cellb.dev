/**
 * A bundle's own built-in modules, for its `import()` calls the bundler left to run time (a
 * computed specifier): on workerd such an `import("node:path")` gets the module a static import
 * of it gets (statewalker/cellb.dev#557). esbuild cannot link them, so a bundle that has such
 * calls is built once more with `cellb:bundle-builtins` injected: a module publishing, as
 * `<target>`, `{ "<specifier>": () => import("<specifier>") }` for each built-in module asked,
 * each import resolved as the bundle's static imports of it are, so a call reaches the same
 * instance (an overlay of the bundle, a polyfill bundled in, or the host's module it leaves
 * external). A specifier the bundle cannot resolve is left to the host's `import()`.
 */
import type { Metafile, Plugin } from "esbuild";
import { prefixModule } from "../bindings/module-registry.js";
import type { RequiredModule, RequireHost } from "./workerd-require.js";

/** The module the second build injects (bundleBuiltinsPlugin). */
export const BUNDLE_BUILTINS = "cellb:bundle-builtins";

/**
 * esbuild: serves BUNDLE_BUILTINS, publishing the bundle's instances of `specs` as `target`;
 * with `requires`, also as `{ "<specifier>": () => require("<specifier>") }`, for the modules the
 * bundle has (what esbuild's `require()` gives: requiredNamespace), for a `require()` of
 * `node:module`'s createRequire() (statewalker/cellb.dev#558).
 */
export function bundleBuiltinsPlugin(
  specs: readonly string[],
  target: string,
  requires?: string,
): Plugin {
  const q = JSON.stringify;
  return {
    name: "cells-bundle-builtins",
    setup(b) {
      b.onResolve({ filter: /^cellb:bundle-builtins$/ }, () => ({
        path: "builtins",
        namespace: "cells-bundle-builtins",
      }));
      b.onLoad({ filter: /.*/, namespace: "cells-bundle-builtins" }, async () => {
        const lines = [
          `${target} = { ${specs.map((s) => `${q(s)}: () => import(${q(`cellb-builtin:${s}`)})`).join(", ")} };`,
        ];
        if (requires) {
          // Not one it leaves out: esbuild's `require()` of that would throw in a browser.
          const bundled: string[] = [];
          for (const s of specs) {
            const r = await b.resolve(s, { kind: "require-call", resolveDir: "/" });
            if (!r.errors.length && !r.external) bundled.push(s);
          }
          lines.push(
            `${requires} = { ${bundled.map((s) => `${q(s)}: () => require(${q(`cellb-builtin:${s}`)})`).join(", ")} };`,
          );
        }
        return { contents: lines.join("\n"), loader: "js" };
      });
      // Each as a static import of it in the bundle resolves (the other plugins first).
      b.onResolve({ filter: /^cellb-builtin:/ }, async (a) => {
        const spec = a.path.slice("cellb-builtin:".length);
        const r = await b.resolve(spec, { kind: "import-statement", resolveDir: a.resolveDir });
        if (r.errors.length) return { path: spec, external: true };
        return {
          path: r.path,
          external: r.external,
          namespace: r.namespace,
          sideEffects: r.sideEffects,
          pluginData: r.pluginData,
          suffix: r.suffix,
        };
      });
    },
  };
}

/**
 * The built-in modules a bundle imports statically, by the specifiers workerd registers them as
 * (`node:buffer` for a bare `buffer` with `nodeCompat`), from its build's metafile.
 */
export function staticBuiltinImports(
  metafile: Metafile,
  isBareBuiltin: (name: string) => boolean,
): string[] {
  const specs = new Set<string>();
  for (const input of Object.values(metafile.inputs))
    for (const i of input.imports) {
      const spec = i.original ?? i.path;
      if (i.kind === "require-resolve") continue;
      if (/^(node|cloudflare):/.test(spec)) specs.add(spec);
      else if (isBareBuiltin(spec)) specs.add(`node:${spec}`);
    }
  return [...specs].sort();
}

const namespaces = new WeakMap<object, object>();

/**
 * The namespace of a module a bundle has, from what esbuild's `require()` of it gives: an ES
 * module's exports (esbuild's `__toCommonJS` object, marked `__esModule`), else a CommonJS
 * module's `module.exports`, which the namespace the bundle's imports get has as its default and
 * whose own keys it reads (esbuild's `__toESM`). One per module.
 */
export function requiredNamespace(value: unknown): object {
  const exports = value as Record<string, unknown>;
  if (exports !== null && typeof exports === "object" && exports.__esModule) return exports;
  if (exports === null || (typeof exports !== "object" && typeof exports !== "function"))
    return { default: exports };
  let ns = namespaces.get(exports);
  if (!ns) {
    ns = { default: exports };
    for (const key of Object.keys(exports))
      if (key !== "default")
        Object.defineProperty(ns, key, { get: () => exports[key], enumerable: true });
    namespaces.set(exports, ns);
  }
  return ns;
}

/**
 * What a bundle built by bundleWorkerForBrowser, or a site's main module, publishes in the
 * realm's `__cellsGlobals` while it is evaluated (its host's, which it finds then, so that each
 * project of a realm has its own): its built-in modules, for its `import()` and `require()` calls
 * (bundleBuiltinsPlugin), and its own namespace (publishBundleExports).
 */
export interface BundleGlobals {
  bundleBuiltins?: Record<string, () => Promise<unknown>>;
  bundleRequires?: Record<string, () => unknown>;
  mainModule?: RequiredModule;
}

/** The expression a bundle publishes BundleGlobals in (the realm's `__cellsGlobals`). */
export const BUNDLE_GLOBALS = "(globalThis.__cellsGlobals ??= {})";

/**
 * `text`, esbuild's ESM bundle, that publishes its own exports as BundleGlobals' `mainModule`
 * while it is evaluated, for a `require()` of the bundle itself (workerd-require.ts,
 * statewalker/cellb.dev#558): an object reading each export's binding (as a namespace does,
 * before it is initialized too), and whether its evaluation ended. Undefined when its exports
 * are not esbuild's one `export { … };` clause.
 */
export function publishBundleExports(text: string): string | undefined {
  if (/^export \*/m.test(text)) return undefined;
  const clauses = [...text.matchAll(/^export \{([^}]*)\};$/gm)];
  if (clauses.length > 1) return undefined;
  const getters: string[] = [];
  for (const entry of (clauses[0]?.[1] ?? "").split(",")) {
    const e = entry.trim();
    if (!e) continue;
    const m = /^([\p{L}\p{N}_$]+)(?:\s+as\s+([\p{L}\p{N}_$]+|"(?:[^"\\]|\\.)*"))?$/u.exec(e);
    if (!m) return undefined;
    const exported = m[2]?.startsWith('"') ? (JSON.parse(m[2]) as string) : (m[2] ?? m[1]);
    getters.push(`get ${JSON.stringify(exported)}() { return ${m[1]}; }`);
  }
  return prefixModule(
    `${text}\n__cellbMain.evaluating = false;\n`,
    `const __cellbMain = (${BUNDLE_GLOBALS}.mainModule = { namespace: { ${getters.join(", ")} }, evaluating: true });\n`,
  );
}

/**
 * What workerd's `require()` finds in a realm that runs a project's bundle or site
 * (workerd-require.ts): `index.js`, the bundle or the site's main module (BundleGlobals'
 * `mainModule`, still evaluating until it is published), and the built-in modules, the bundle's
 * own where it has them, else `realm`'s.
 */
export function realmRequireHost(
  globals: BundleGlobals,
  realm: (specifier: string) => object,
): RequireHost {
  return {
    modules: ["index.js"],
    module: () => globals.mainModule ?? { namespace: {}, evaluating: true },
    builtin: (spec) => {
      const own = globals.bundleRequires?.[spec];
      return own ? requiredNamespace(own()) : realm(spec);
    },
  };
}
