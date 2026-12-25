/**
 * Node side of a browser-hosted project: bundles Worker code for a browser realm, for
 * `browserProjectRuntime({ code: { bundle } })`. The bundle reads `cloudflare:workers` and the
 * Workers globals (`Response` with status 101, `WebSocketPair`) from what that runtime installs;
 * with nodejs_compat, `node:*` modules (and their bare names) become browser polyfills.
 */

import { builtinModules, createRequire } from "node:module";
import { resolve } from "node:path";
import { type BuildOptions, build, type Metafile } from "esbuild";
import { prefixModule, routeComputedImports } from "../bindings/module-registry.js";
import { NODE_POLYFILL_FILES, NODE_POLYFILL_PACKAGES } from "../node-compat/modules.js";
import { PROJECT_WORKERS_MODULE_SHIM } from "./browser-modules.js";
import {
  BUNDLE_BUILTINS,
  BUNDLE_GLOBALS,
  bundleBuiltinsPlugin,
  publishBundleExports,
  staticBuiltinImports,
} from "./bundle-builtins.js";
import { BUNDLE_IMPORT, BUNDLE_IMPORT_PRELUDE } from "./dynamic-import.js";
import { IMPORT_META_PRELUDE } from "./import-meta.js";
import { lowerAwait } from "./lower-await.js";
import { type ModuleRule, moduleRulesPlugin } from "./module-rules.js";
import { nativeAsyncGenerators } from "./native-async-generators.js";
import { ownModule } from "./own-module.js";
import { timersModuleSource } from "./scheduler.js";
import {
  globalAliasesSource,
  OWN_GLOBAL_NAMES,
  ownGlobalsSource,
  PROCESS_GLOBAL_DEFINES,
  SELF_GLOBAL_SOURCE,
  WORKERS_GLOBAL_ALIASES,
  WORKERS_GLOBAL_NAMES,
  WRITABLE_GLOBALS_SOURCE,
  workersGlobalDefines,
} from "./workers-global-names.js";

const pkg = resolve(import.meta.dirname, "../..");
const requireFromPkg = createRequire(resolve(pkg, "package.json"));

/**
 * A Node.js module with no browser polyfill, as an ES module: every export the module has on
 * this Node.js (the bundler runs on it) is a function that throws when called (a class to extend
 * too), and the default export answers any member the same way.
 */
function nodeStub(name: string): string {
  let names: string[] = [];
  try {
    names = Object.keys(requireFromPkg(name)).filter((n) => n !== "default");
  } catch {
    // not a module of this Node.js: the default export only
  }
  const what = JSON.stringify(name);
  return [
    `const fail = (key) => { throw new Error(${what} + "." + key + " is not available in browsers (nodejs_compat)"); };`,
    "const stub = (key) => function () { fail(key); };",
    ...names.map(
      (n, i) =>
        `const s${i} = stub(${JSON.stringify(n)}); export { s${i} as ${JSON.stringify(n)} };`,
    ),
    "export default new Proxy(Object.create(null), {",
    "  get(target, key) {",
    '    if (typeof key === "symbol" || key === "then" || key === "__esModule") return undefined;',
    "    if (!Object.hasOwn(target, key)) target[key] = stub(String(key));",
    "    return target[key];",
    "  },",
    "});",
  ].join("\n");
}

// The realm's own global, where the host gives none (a host older than the bundle), through an
// alias: `globalThis.<name>` here would be the substituted global (workersGlobalDefines) itself.
const GLOBALS_SHIM = `const __cellbRealm = globalThis; ${WORKERS_GLOBAL_NAMES.map((n) => `export const ${n} = __cellbRealm.__cellsGlobals.${n} ?? __cellbRealm.${n};`).join(" ")} ${WRITABLE_GLOBALS_SOURCE} ${timersModuleSource("__cellbRealm")} ${SELF_GLOBAL_SOURCE} ${ownGlobalsSource(OWN_GLOBAL_NAMES)}`;

/** A bare Node.js built-in name ("path", "fs/promises"): nodejs_compat takes it as `node:…`. */
const bareBuiltin = new Set(builtinModules.filter((m) => !m.startsWith("_") && !m.includes(":")));

/** Bundles the Worker module at `entry` into one ES module for `browserProjectRuntime`. */
export async function bundleWorkerForBrowser(
  entry: string,
  opts: {
    nodeCompat?: boolean;
    /**
     * Lower `await` to generators (default: with `nodeCompat`), so that the node:async_hooks
     * polyfill carries AsyncLocalStorage stores through it. `false` only for browsers with TC39
     * AsyncContext, whose engine carries them through native awaits; a lowered bundle runs there
     * too.
     */
    lowerAwait?: boolean;
    /** wrangler `rules` for non-JS imports (the defaults: `.wasm`, `.bin`, `.txt`…, as wrangler). */
    rules?: ModuleRule[];
    /** wrangler's `keep_names` (default `true`): `false` adds no `__name()` calls to functions. */
    keepNames?: boolean;
  } = {},
): Promise<string> {
  const lower = opts.lowerAwait ?? opts.nodeCompat;
  const options = (esbuildLowers: boolean): BuildOptions & { write: false } => ({
    entryPoints: [entry],
    write: false,
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    // Function names are observable (the npm assert polyfill reports its caller's name as the
    // operator); bundling must not rename them, unless the project says so.
    keepNames: opts.keepNames ?? true,
    // nodejs_compat: `await` lowered to generators, so that each one resumes through
    // Promise.prototype.then and carries its AsyncLocalStorage stores (node-compat/async_hooks.ts).
    ...(esbuildLowers
      ? { supported: { "async-await": false, "async-generator": false, "for-await": false } }
      : {}),
    logLevel: "silent",
    // Which built-in modules it imports (staticBuiltinImports).
    metafile: true,
    // workerd's `import.meta`, for the project's flags (import-meta.ts).
    banner: { js: IMPORT_META_PRELUDE },
    define: {
      ...workersGlobalDefines(),
      // nodejs_compat: the bundle's own process, through the global object too, as on workerd.
      ...(opts.nodeCompat ? PROCESS_GLOBAL_DEFINES : {}),
    },
    inject: [
      "cells:globals",
      WORKERS_GLOBAL_ALIASES,
      ...(opts.nodeCompat ? [ownModule(import.meta.dirname, "../node-compat/globals")] : []),
    ],
    plugins: [
      {
        name: "cells-browser",
        setup(b) {
          // nodejs_compat: node:* → browser polyfills, bundled in.
          if (opts.nodeCompat)
            b.onResolve({ filter: /^(node:)?[a-z_/]+$/ }, (a) => {
              const name = a.path.startsWith("node:") ? a.path : `node:${a.path}`;
              if (!a.path.startsWith("node:") && !bareBuiltin.has(a.path)) return undefined;
              const file = NODE_POLYFILL_FILES[name];
              if (file) return { path: ownModule(import.meta.dirname, `../node-compat/${file}`) };
              const polyfill = NODE_POLYFILL_PACKAGES[name];
              // "buffer/" (trailing slash): the npm package, not the Node.js built-in of that name
              if (polyfill) return { path: requireFromPkg.resolve(`${polyfill}/`) };
              // No browser polyfill: a stub that loads and throws when used, as wrangler's
              // nodejs_compat stubs do on Cloudflare (libraries import such modules in code
              // paths a Worker never takes, e.g. a CLI's login).
              return { path: name, namespace: "cells-node-stub" };
            });
          b.onLoad({ filter: /.*/, namespace: "cells-node-stub" }, (a) => ({
            contents: nodeStub(a.path),
            loader: "js",
          }));
          b.onResolve({ filter: /^cloudflare:email$/ }, () => ({
            path: ownModule(import.meta.dirname, "cloudflare-email"),
          }));
          b.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({
            path: ownModule(import.meta.dirname, "cloudflare-sockets"),
          }));
          b.onResolve({ filter: /^cloudflare:workflows$/ }, () => ({
            path: ownModule(import.meta.dirname, "cloudflare-workflows"),
          }));
          b.onResolve(
            { filter: /^cloudflare:workers$|^cells:globals$|^cellb:global-aliases$/ },
            (a) => ({
              path: a.path,
              namespace: "cells",
            }),
          );
          b.onLoad({ filter: /.*/, namespace: "cells" }, (a) => ({
            contents:
              a.path === "cloudflare:workers"
                ? PROJECT_WORKERS_MODULE_SHIM
                : a.path === WORKERS_GLOBAL_ALIASES
                  ? globalAliasesSource("cells:globals")
                  : GLOBALS_SHIM,
            loader: "js",
          }));
        },
      },
      moduleRulesPlugin(opts.rules),
    ],
  });
  // An `import()` esbuild leaves to run time (a computed specifier) goes to the realm's
  // `__cellsGlobals.importFrom` (dynamic-import.ts: as workerd serve's one module `index.js`
  // resolves it, statewalker/cellb.dev#557), and the `require()` of node:module's createRequire()
  // to its `createRequire` (workerd-require.ts, statewalker/cellb.dev#558): the built-in modules
  // the bundle imports are its own instances of them (bundle-builtins.ts: the bundle built once
  // more with them), and a `require()` finds the bundle itself (publishBundleExports).
  const bundle = async (esbuildLowers: boolean, post: (text: string) => string) => {
    const o = options(esbuildLowers);
    const first = await build(o);
    const text = post(first.outputFiles[0].text);
    const requires = Object.keys((first.metafile as Metafile).inputs).some((p) =>
      /node-compat\/module\.[jt]s$/.test(p),
    );
    if (!requires && routeComputedImports(text, BUNDLE_IMPORT) === undefined) return text;
    const specs = staticBuiltinImports(
      first.metafile as Metafile,
      (name) => !!opts.nodeCompat && bareBuiltin.has(name),
    );
    const again = await build({
      ...o,
      inject: [...(o.inject ?? []), BUNDLE_BUILTINS],
      plugins: [
        bundleBuiltinsPlugin(
          specs,
          `${BUNDLE_GLOBALS}.bundleBuiltins`,
          requires ? `${BUNDLE_GLOBALS}.bundleRequires` : undefined,
        ),
        ...(o.plugins ?? []),
      ],
    });
    const lowered = post(again.outputFiles[0].text);
    const routed = routeComputedImports(lowered, BUNDLE_IMPORT);
    const out = routed === undefined ? lowered : prefixModule(routed, `${BUNDLE_IMPORT_PRELUDE}\n`);
    return (requires && publishBundleExports(out)) || out;
  };
  try {
    // Its lowered async generators' objects as workerd's (native-async-generators.ts).
    return await bundle(!!lower, nativeAsyncGenerators);
  } catch (err) {
    // esbuild cannot lower a top-level await, and refuses to keep one while it lowers the rest
    // (Astro's builds have one: `await import(…)` of the live content config). Such code is
    // bundled as it is, then lowered by lowerAwait, which leaves top-level awaits native: module
    // evaluation runs in no request's context, so they carry no store anyway.
    if (!lower || !/Top-level await is not available/.test(String(err))) throw err;
    return await bundle(false, lowerAwait);
  }
}
