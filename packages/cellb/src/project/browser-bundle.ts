/**
 * Node side of a browser-hosted project: bundles Worker code for a browser realm, for
 * `browserProjectRuntime({ code: { bundle } })`. The bundle reads `cloudflare:workers` and the
 * Workers globals (`Response` with status 101, `WebSocketPair`) from what that runtime installs;
 * with nodejs_compat, `node:*` modules (and their bare names) become browser polyfills.
 */

import { builtinModules, createRequire } from "node:module";
import { resolve } from "node:path";
import { type BuildOptions, build } from "esbuild";
import { NODE_POLYFILL_FILES, NODE_POLYFILL_PACKAGES } from "../node-compat/modules.js";
import { PROJECT_WORKERS_MODULE_SHIM } from "./browser-modules.js";
import { IMPORT_META_PRELUDE } from "./import-meta.js";
import { lowerAwait } from "./lower-await.js";
import { type ModuleRule, moduleRulesPlugin } from "./module-rules.js";
import { ownModule } from "./own-module.js";
import { timersModuleSource } from "./scheduler.js";
import {
  OWN_GLOBAL_NAMES,
  ownGlobalsSource,
  PROCESS_GLOBAL_DEFINES,
  SELF_GLOBAL_SOURCE,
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
    // operator); bundling must not rename them.
    keepNames: true,
    // nodejs_compat: `await` lowered to generators, so that each one resumes through
    // Promise.prototype.then and carries its AsyncLocalStorage stores (node-compat/async_hooks.ts).
    ...(esbuildLowers
      ? { supported: { "async-await": false, "async-generator": false, "for-await": false } }
      : {}),
    logLevel: "silent",
    // workerd's `import.meta`, for the project's flags (import-meta.ts).
    banner: { js: IMPORT_META_PRELUDE },
    define: {
      ...workersGlobalDefines(),
      // nodejs_compat: the bundle's own process, through the global object too, as on workerd.
      ...(opts.nodeCompat ? PROCESS_GLOBAL_DEFINES : {}),
    },
    inject: [
      "cells:globals",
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
          b.onResolve({ filter: /^cloudflare:workers$|^cells:globals$/ }, (a) => ({
            path: a.path,
            namespace: "cells",
          }));
          b.onLoad({ filter: /.*/, namespace: "cells" }, (a) => ({
            contents: a.path === "cloudflare:workers" ? PROJECT_WORKERS_MODULE_SHIM : GLOBALS_SHIM,
            loader: "js",
          }));
        },
      },
      moduleRulesPlugin(opts.rules),
    ],
  });
  try {
    return (await build(options(!!lower))).outputFiles[0].text;
  } catch (err) {
    // esbuild cannot lower a top-level await, and refuses to keep one while it lowers the rest
    // (Astro's builds have one: `await import(…)` of the live content config). Such code is
    // bundled as it is, then lowered by lowerAwait, which leaves top-level awaits native: module
    // evaluation runs in no request's context, so they carry no store anyway.
    if (!lower || !/Top-level await is not available/.test(String(err))) throw err;
    return lowerAwait((await build(options(false))).outputFiles[0].text);
  }
}
