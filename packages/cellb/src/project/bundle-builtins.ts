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

/** The module the second build injects (bundleBuiltinsPlugin). */
export const BUNDLE_BUILTINS = "cellb:bundle-builtins";

/** esbuild: serves BUNDLE_BUILTINS, publishing the bundle's instances of `specs` as `target`. */
export function bundleBuiltinsPlugin(specs: readonly string[], target: string): Plugin {
  const q = JSON.stringify;
  return {
    name: "cells-bundle-builtins",
    setup(b) {
      b.onResolve({ filter: /^cellb:bundle-builtins$/ }, () => ({
        path: "builtins",
        namespace: "cells-bundle-builtins",
      }));
      b.onLoad({ filter: /.*/, namespace: "cells-bundle-builtins" }, () => ({
        contents: `${target} = { ${specs.map((s) => `${q(s)}: () => import(${q(`cellb-builtin:${s}`)})`).join(", ")} };`,
        loader: "js",
      }));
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
