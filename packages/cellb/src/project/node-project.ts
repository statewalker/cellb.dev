import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setFlagsFromString } from "node:v8";
import { Worker as NodeWorker, type ResourceLimits } from "node:worker_threads";
import {
  type BuildOptions,
  build,
  version as esbuildVersion,
  type Metafile,
  type PluginBuild,
} from "esbuild";
import { applyD1Migrations } from "../bindings/d1-migrations.js";
import { loadedWorkerEvents } from "../bindings/loaded-worker-events.js";
import {
  analyzeModule,
  exportNamesByModule,
  IMPORT_FROM,
  type ModuleExports,
  prefixModule,
  routeComputedImports,
} from "../bindings/module-registry.js";
import {
  commonJsRequireOf,
  compileWasmModules,
  type LogSink,
  loadedCompat,
  type ModuleLoader,
  moduleText,
  outboundFetch,
  type WorkerCode,
  wasmModulesOf,
} from "../bindings/worker-loader.js";
import {
  currentWorkerDispatch,
  type WorkerDispatch,
  workerDispatch,
  workerNextTick,
} from "../core/dispatch-exceptions.js";
import { ctxExports, setLoadedEventScope } from "../core/handles.js";
import { inIoContext } from "../core/io-context.js";
import { checkMemoryMb, MEMORY_LIMIT_EXCEEDED } from "../core/memory-limit.js";
import { NETWORK_OPTIONS, type NetworkOptions } from "../core/network.js";
import type { WorkerModule } from "../core/runtime.js";
import { setRealmCloudflare } from "../core/workerd-extensions.js";
import { isolatedModuleLoader } from "../isolate/host.js";
import type { PortLike } from "../isolate/protocol.js";
import { type ProcessVersion, workerdProcessVersion } from "../node-compat/process-version.js";
import { workerAsyncHooks } from "../node-compat/request-bound-async-hooks.js";
import type { CellStorage } from "../ports.js";
import { BUILD_ID } from "../version.js";
import { type RedirectPolicy, workersFetch } from "../ws/workers-fetch.js";
import { BUNDLE_BUILTINS, bundleBuiltinsPlugin } from "./bundle-builtins.js";
import * as workersClasses from "./cloudflare-workers.js";
import { compileCompatibilityFlags } from "./compatibility-flags.js";
import { BUNDLE_IMPORT, registeredBuiltinModules, workerdDynamicImport } from "./dynamic-import.js";
import { importMetaShaper } from "./import-meta.js";
import { bundleIsolateEntry, prebuiltIsolateEntry } from "./isolate-entry.js";
import { parseJsonc } from "./jsonc.js";
import { type ModuleRule, moduleRulesPlugin, type RuleFiles } from "./module-rules.js";
import { nodeWorkerFetch, nodeWorkerNetwork } from "./node-network.js";
import { warnThroughInspector } from "./node-runtime-warnings.js";
import { unbundledWorkerCode } from "./node-unbundled.js";
import { ownModule } from "./own-module.js";
import {
  countPrepared,
  type PreparedCache,
  preparedCache,
  preparedCacheDir,
  preparedCacheKey,
} from "./prepared-cache.js";
import { holdsPrepared, keepPrepared, loadKey, takePrepared } from "./prepared-project.js";
import {
  globalsFlagsModuleSource,
  type WorkerGlobalsFlags,
  workerGlobalsFlagsOf,
} from "./worker-globals-flags.js";
import { afterMicrotasks, type WorkerScope, workerScope } from "./worker-scope.js";
import {
  globalAliasesSource,
  globalObjectDefines,
  globalObjectSource,
  ownGlobalDefines,
  ownGlobalsSource,
  PROCESS_GLOBAL_DEFINES,
  SELF_GLOBAL_SOURCE,
  WORKERS_GLOBAL_ALIASES,
  workersGlobalDefines,
} from "./workers-global-names.js";
import { beaconSender, navigatorGlobals } from "./workers-navigator.js";
import {
  bindsAsyncLocalStorageSnapshot,
  checkRunnableConfig,
  cloudflareGlobalOf,
  compatibilityFlagsOf,
  containerFileText,
  createProjectRuntime,
  dispatchExceptionPolicyOf,
  enhancedErrorSerialization,
  handlesCrossRequestPromises,
  hasNodeAls,
  hasNodeCompat,
  loadProjectBindings,
  loadTimeEnv,
  NODE_COMPAT_GLOBALS,
  navigatorFlagsOf,
  nodeCompatGlobals,
  nodeCompatModules,
  nodeModulesOf,
  type ProjectHost,
  type ProjectRuntime,
  populatesProcessEnv,
  processEnvOf,
  processVersionOf,
  readContainerFiles,
  redirectsOf,
  requestPolicyOf,
  WRANGLER_FILES,
  type WranglerConfig,
  webSocketFlagsOf,
} from "./wrangler.js";

/** Reads `wrangler.jsonc` / `wrangler.json` of a project directory (celld reads the same files). */
export function readWranglerConfig(dir: string): WranglerConfig {
  for (const name of WRANGLER_FILES) {
    const p = join(dir, name);
    if (existsSync(p))
      // Container images may name files of the project: read them now (celld builds Docker images instead).
      return readContainerFiles(parseJsonc(readFileSync(p, "utf8")) as WranglerConfig, (file) =>
        containerFileText(file, readFileSync(resolve(dir, file))),
      );
  }
  throw new Error(`no wrangler.jsonc or wrangler.json in ${dir}`);
}

/** A bare Node.js built-in specifier ("path", "fs/promises"), not one of a package. */
/** The Node host's log (`ProjectHost.log`): stderr, where workerd serve prints its diagnostics. */
export const writeStderr = (message: string) => {
  process.stderr.write(`${message}\n`);
};

const nodeBuiltinName = new RegExp(
  `^(${builtinModules
    .filter((m) => !m.startsWith("_") && !m.includes(":"))
    .map((m) => m.replace(/[/]/g, "\\/"))
    .join("|")})$`,
);

/** Worker code's `node:fs` under nodejs_compat on Node: Node's own, with workerd's `/bundle`. */
const FS_OVERLAY = `import * as real from "node:fs";
import { bundleFs } from "cellb:bundle-fs";
export * from "node:fs";
const o = bundleFs(real);
export const { existsSync, readFileSync, statSync, lstatSync, readdirSync, accessSync, readFile, stat, lstat, readdir, access, promises } = o;
export default { ...real, ...o };`;
/** Worker code's `node:fs/promises`, the same way. */
const FS_PROMISES_OVERLAY = `import * as real from "node:fs/promises";
import { bundleFsPromises } from "cellb:bundle-fs";
export * from "node:fs/promises";
const o = bundleFsPromises(real);
export const { readFile, stat, lstat, readdir, access } = o;
export default o;`;

/**
 * Worker code's `node:timers` under nodejs_compat on Node: Node's own, but a callback's exception is
 * logged as the Worker's uncaught one, as workerd's timers (node-compat/worker-timers.ts,
 * statewalker/cellb.dev#594).
 */
const TIMERS_OVERLAY = `import * as real from "node:timers";
import { workerNodeTimers } from "cellb:worker-timers";
export * from "node:timers";
const o = workerNodeTimers(real);
export const { setTimeout, setInterval, setImmediate } = o;
export default { ...real.default, ...o };`;
/**
 * nodejs_compat_v2's global `setImmediate` of Worker code on Node, the same way (injected), and
 * `__cellbNodeGlobals`, which Worker code reads `setImmediate` through the global object as
 * (`globalObjectDefines`).
 */
const NODE_GLOBAL_OBJECT_NAMES = ["setImmediate"];
const NODE_GLOBALS_MODULE = `import { workerSetImmediate } from "cellb:worker-timers";
const realm = globalThis;
export const setImmediate = workerSetImmediate(() => realm.setImmediate);
${globalObjectSource("__cellbNodeGlobals", NODE_GLOBAL_OBJECT_NAMES)}`;

/**
 * Worker code's `node:module` (an ES module's import) under nodejs_compat on Node: Node's own, but
 * `createRequire()` takes only what workerd's takes (node-compat/module.ts).
 */
const MODULE_OVERLAY = `import * as real from "node:module";
import { createRequirePath } from "cellb:module-check";
export * from "node:module";
export function createRequire(path) {
  return real.createRequire(createRequirePath(path));
}
export default new Proxy(real.default, {
  get: (target, key, receiver) =>
    key === "createRequire" ? createRequire : Reflect.get(target, key, receiver),
});`;

/**
 * Worker code's `node:module` in a project's bundle, by its compiled `flags`: Node's own, but
 * `createRequire()` is workerd's (workerd-require.ts, statewalker/cellb.dev#558). Its `require()`
 * finds the bundle, as workerd serve's one module `index.js` (its namespace from `key`'s entry of
 * `__cellsBundleModules`, which the bundle sets: ownBundleModule), and the built-in modules
 * workerd registers for the flags: the bundle's own instance of an overlay, a bundled module or
 * one of cellb's (imported here), else the namespace of the Node.js built-in the bundle leaves to
 * Node, loaded when asked for (node-builtin-namespace.ts).
 */
async function workerdModuleOverlay(
  b: PluginBuild,
  flags: ReadonlySet<string>,
  key: string,
  names?: string[],
): Promise<string> {
  const q = JSON.stringify;
  const imports: string[] = [];
  const entries: string[] = [];
  for (const spec of registeredBuiltinModules(flags)) {
    if (spec === "node:module") {
      entries.push(`${q(spec)}: () => self`);
      continue;
    }
    // As the bundle's static imports of it resolve.
    const r = await b.resolve(spec, { kind: "import-statement", resolveDir: import.meta.dirname });
    if (r.errors.length) continue;
    // A Node.js built-in on demand; cellb's modules (in the bundle or not) as the bundle has them.
    if (r.external && r.path.startsWith("node:"))
      entries.push(`${q(spec)}: () => builtinNamespace(${q(r.path)})`);
    else {
      const id = `b${imports.length}`;
      imports.push(`import * as ${id} from ${q(spec)};`);
      entries.push(`${q(spec)}: () => ${id}`);
    }
  }
  return [
    'import * as real from "node:module";',
    'import { workerdCreateRequire } from "cellb:workerd-require";',
    'import { builtinNamespace } from "cellb:builtin-namespace";',
    'import * as self from "cellb:module-self";',
    ...imports,
    'export * from "node:module";',
    `const builtins = { ${entries.join(", ")} };`,
    // The bundle, workerd serve's one module (ownBundleModule), or each module of an unbundled
    // project as it published itself (publishedModule).
    names
      ? `const bundle = (name) => globalThis.__cellsBundleModules?.[${q(key)}]?.[name] ?? { namespace: {}, evaluating: true };`
      : `const bundle = () => globalThis.__cellsBundleModules?.[${q(key)}] ?? { namespace: {}, evaluating: true };`,
    `export const createRequire = workerdCreateRequire(new Set(${q([...flags])}), { modules: ${q(names ?? ["index.js"])}, module: bundle, builtin: (spec) => builtins[spec]() });`,
    "export default new Proxy(real.default, {",
    "  get: (target, key, receiver) =>",
    '    key === "createRequire" ? createRequire : Reflect.get(target, key, receiver),',
    "});",
  ].join("\n");
}

/**
 * `text`, a project's bundle, that publishes its own namespace for the `require()` of its
 * `node:module` (workerdModuleOverlay): it imports itself (`file`, its name), and says when its
 * evaluation ends.
 */
function ownBundleModule(text: string, file: string, key: string): string {
  const own = `globalThis.__cellsBundleModules[${JSON.stringify(key)}]`;
  return prefixModule(
    `${text}\n${own}.evaluating = false;\n`,
    `import * as __cellbOwn from ${JSON.stringify(`./${file}`)};\n(globalThis.__cellsBundleModules ??= {})[${JSON.stringify(key)}] = { namespace: __cellbOwn, evaluating: true };\n`,
  );
}

/**
 * Module `name` of an unbundled project (node-unbundled.ts) publishing its namespace while it is
 * evaluated, as ownBundleModule does for a bundle: workerd's `require()` finds the modules that
 * have run (or are running) so. One nothing has imported yet is not found there: workerd's
 * evaluates it then.
 */
function publishedModule(text: string, name: string, key: string, synthetic: boolean): string {
  const q = JSON.stringify;
  const own = `globalThis.__cellsBundleModules[${q(key)}][${q(name)}]`;
  return prefixModule(
    `${text}\n${own}.evaluating = false;\n`,
    `import * as __cellbOwn from ${q(`memory:${name}`)};\n((globalThis.__cellsBundleModules ??= {})[${q(key)}] ??= {})[${q(name)}] = { namespace: __cellbOwn, evaluating: true, synthetic: ${synthetic} };\n`,
  );
}

/** Each module of loaded code as ES module text, as it was given (moduleText). */
function moduleTexts(code: WorkerCode): Record<string, string> {
  const texts: Record<string, string> = {};
  const names = new Set(Object.keys(code.modules));
  const require = commonJsRequireOf(code);
  for (const [name, m] of Object.entries(code.modules))
    texts[name] = moduleText(m, name, names, require);
  return texts;
}

/** Whether loaded code has wasm modules: its text names this process's compiled modules. */
const hasWasm = (code: WorkerCode) =>
  Object.values(code.modules).some((m) => typeof m === "object" && "wasm" in m && !!m.wasm);

/** The prepared code of loaded Workers (prepared-cache.ts): on disk for a published build. */
let prepared: PreparedCache | undefined;
const preparedCode = () => (prepared ??= preparedCache({ ...preparedCacheDir(BUILD_ID) }));

/**
 * The modules of loaded code as ES module text, each `import()` the bundler cannot link going to
 * the `cellb:modules` registry instead (module-registry.ts).
 */
function loadedModuleTexts(
  code: WorkerCode,
  texts: Record<string, string> = moduleTexts(code),
): {
  modules: Record<string, string>;
  registry: string;
} {
  const modules: Record<string, string> = {};
  const exports = new Map<string, ModuleExports>();
  for (const [name, text] of Object.entries(texts)) {
    // One parse per module: the import() calls to route, the exports the registry lists, and
    // its `import.meta`, its own (`cellb:import-meta`, importMetaModule).
    const analysis = analyzeModule(text, name, {
      importMeta: `${IMPORT_META_OF}(${JSON.stringify(name)})`,
    });
    exports.set(name, analysis?.exports ?? { names: [], stars: [] });
    const routed = analysis?.routed;
    let prelude = analysis?.routesImports
      ? `import { importFrom as ${IMPORT_FROM} } from "cellb:modules"; `
      : "";
    // The main module evaluates the registry, so it is there before any code runs.
    if (name === code.mainModule && !prelude) prelude = 'import "cellb:modules"; ';
    modules[name] = prelude ? prefixModule(routed ?? text, prelude) : (routed ?? text);
  }
  const flags = compileCompatibilityFlags(code.compatibilityDate, code.compatibilityFlags);
  return {
    modules,
    registry: registrySource(Object.keys(texts), exports, code.mainModule, flags),
  };
}

/** Serves `cellb:import-meta` (importMetaModule) to a build of `code`'s modules. */
function importMetaPlugin(b: PluginBuild, code: WorkerCode): void {
  b.onResolve({ filter: /^cellb:import-meta$/ }, () => ({
    path: "import-meta",
    namespace: "cells-import-meta",
  }));
  b.onLoad({ filter: /.*/, namespace: "cells-import-meta" }, () => ({
    contents: importMetaModule(code),
    loader: "js",
    resolveDir: import.meta.dirname,
  }));
}

/** The function each module of loaded code reads its `import.meta` from (importMetaModule). */
const IMPORT_META_OF = "__cellbImportMetaOf";

/**
 * The module (`cellb:import-meta`, injected into the bundle of loaded code) that gives each module
 * of `code` its own `import.meta`, as workerd does a loaded Worker's modules: workerd's for the
 * code's own date and flags (import-meta.ts), at `file:///bundle/<module name>`, `main` for its
 * main module alone; one object per module.
 */
function importMetaModule(code: WorkerCode): string {
  const flags = compileCompatibilityFlags(code.compatibilityDate, code.compatibilityFlags);
  const read = ["new_module_registry", "python_workers", "nodejs_compat_v2"].filter((f) =>
    flags.has(f),
  );
  const q = JSON.stringify;
  return [
    `import { workerdImportMeta } from ${q(ownModule(import.meta.dirname, "import-meta"))};`,
    `const flags = new Set(${q(read)});`,
    "const metas = new Map();",
    `export function ${IMPORT_META_OF}(name) {`,
    "  let meta = metas.get(name);",
    "  if (meta === undefined) {",
    "    meta = {};",
    `    workerdImportMeta(meta, flags, { url: new URL(name, "file:///bundle/").href, main: name === ${q(code.mainModule)} });`,
    "    metas.set(name, meta);",
    "  }",
    "  return meta;",
    "}",
  ].join("\n");
}

/**
 * What an import of loaded code that names none of its modules becomes: a module that throws when
 * it is evaluated, so the failure comes where workerd's would (when the importing module runs), not
 * at build time or when an unrelated module loads. CommonJS, so any named import of it builds.
 */
function missingModule(spec: string, importer: string) {
  const message = `No such module "${spec}" (imported from "${importer}")`;
  return {
    path: `${importer}\u0000${spec}`,
    namespace: "cells-missing",
    pluginData: `throw new Error(${JSON.stringify(message)});\nmodule.exports = {};`,
  };
}

/**
 * The `cellb:modules` registry of a bundle of loaded code: each module, imported on demand. It
 * also publishes itself as `globalThis.__cellbLoadedModules`, where an isolate thread's module
 * hooks find it (node-entry.ts: `import()` from code built with `Function`).
 */
function registrySource(
  names: string[],
  exports: Map<string, ModuleExports>,
  main: string,
  flags: ReadonlySet<string>,
): string {
  const q = JSON.stringify;
  return [
    `import { workerdDynamicImport } from ${q(ownModule(import.meta.dirname, "dynamic-import"))};`,
    `const names = new Set(${q(names)});`,
    `const table = { ${names.map((n) => `${q(n)}: () => import(${q(`memory:${n}`)})`).join(", ")} };`,
    // `import("cloudflare:workers")` with a computed specifier, as on workerd: the bundle's own
    // module (its classes, and the loaded code's `env` and `exports`), not the realm's import()
    'const runtime = { "cloudflare:workers": () => import("cloudflare:workers"), "cloudflare:workflows": () => import("cloudflare:workflows") };',
    // An `import()` esbuild could not link (a computed specifier, a module's whole name) as
    // workerd answers it, by the code's own flags: its modules, the built-ins, or workerd's error
    // (statewalker/cellb.dev#557).
    `export const importFrom = workerdDynamicImport(new Set(${q([...flags])}), { modules: names, load: (name) => table[name](), builtin: (spec) => (Object.hasOwn(runtime, spec) ? runtime[spec]() : import(spec)) });`,
    `globalThis.__cellbLoadedModules = { main: ${q(main)}, names, exportNames: ${q(exportNamesByModule(exports))}, load: (name) => table[name]() };`,
  ].join("\n");
}

/**
 * Node host: bundles `main` with esbuild (as `celld deploy` does) and builds the runtime.
 * `cloudflare:workers` resolves to cellb's module so user classes extend the
 * runtime's own DurableObject / WorkerEntrypoint.
 */
/** Bundles Worker code (a file, or in-memory modules) with the runtime's module mappings, then imports it. */
export async function bundleWorker(
  entry:
    | { path: string }
    | {
        modules: Record<string, string>;
        main: string;
        /** The `cellb:modules` registry the modules import (loadedModuleTexts). */
        registry?: string;
        /**
         * The loaded code, or an unbundled project's modules (node-unbundled.ts): its modules read
         * their own `import.meta` (importMetaModule).
         */
        code?: WorkerCode;
      },
  logs?: LogSink,
  outbound?: typeof fetch,
  opts: {
    nodeCompat?: boolean;
    standardBinaryType?: boolean;
    pedanticWpt?: boolean;
    /** workerd's `handle_cross_request_promise_resolution` (wrangler.ts). */
    crossRequestPromises?: boolean;
    /** `websocket_close_reason_byte_limit` (default on, as from compatibility date 2026-03-03). */
    closeReasonByteLimit?: boolean;
    /**
     * The Request and fetch flags of the code (`redirectsOf`, a Worker Loader's code's own
     * `requestPolicyOf`): the bundle's `Request`, `Response` and `fetch` read methods, cache
     * modes, `redirect: "error"` and bodies by them (default: a new project's).
     */
    requestPolicy?: RedirectPolicy;
    /** `enhanced_error_serialization` (wrangler.ts): the bundle's `structuredClone` and attachments. */
    enhancedErrors?: boolean;
    /**
     * Without nodejs_compat_v2 (a Worker Loader's code: nodeCompatGlobals), `process`, `Buffer`,
     * `global`, `setImmediate` and `clearImmediate` are no globals of the bundle, as on workerd,
     * though this realm (Node) has them.
     */
    hideNodeGlobals?: boolean;
    scope?: WorkerScope;
    /** wrangler `rules` for non-JS imports (the defaults: `.wasm`, `.bin`, `.txt`…, as wrangler). */
    rules?: ModuleRule[];
    /**
     * With `nodeCompat`: the bundle's own `process.env` (the global `process` and `node:process`
     * are a view of the real process with this `env`), instead of the real one.
     */
    processEnv?: Record<string, string>;
    /**
     * With `nodeCompat`: the Node.js version the bundle's `process` reports, workerd's for the
     * code's flags (`processVersionOf`; `null`: none, as workerd's first process), not this
     * host's. Default: a new project's.
     */
    processVersion?: ProcessVersion;
    /** The addresses the bundle's `fetch` and `WebSocket` may reach (core/network.ts; default: public ones). */
    network?: NetworkOptions;
    /**
     * workerd's `navigator` (navigatorFlagsOf; default: with `language`, as for a recent
     * compatibility date).
     */
    navigator?: { global: boolean; language: boolean };
    /** The globals' compatibility flags (worker-globals-flags.ts; default: a new project's). */
    globalsFlags?: WorkerGlobalsFlags;
    /** `nodejs_als` without `nodeCompat`: `node:async_hooks` alone is Node's. */
    nodeAls?: boolean;
    /**
     * `bind_asynclocalstorage_snapshot_to_request` (bindsAsyncLocalStorageSnapshot): the bundle's
     * `node:async_hooks` is Node's with workerd's request binding (request-bound-async-hooks.ts).
     */
    bindAsyncLocalStorageSnapshot?: boolean;
    /**
     * The Worker's listener exceptions (core/dispatch-exceptions.ts): the bundle's global scope,
     * shared with the Worker's runtime (`CellRuntimeOptions.dispatch`). Default: one of its own
     * (`report`).
     */
    dispatch?: WorkerDispatch;
    /**
     * The Worker's compiled compatibility flags (compatibilityFlagsOf): its modules then see
     * workerd's `import.meta` for them (import-meta.ts), and its `Cloudflare` holds them, unless
     * `cloudflare` is given. Without: the bundle's real `import.meta`, and the realm's `Cloudflare`.
     */
    compatibilityFlags?: ReadonlySet<string>;
    /** The bundle's `Cloudflare` (cloudflareGlobalOf). */
    cloudflare?: object;
    /**
     * A project's `main`: the folder its bundle is kept in (prepared-project.ts). `make`: the
     * bundle is made and kept there, unless it is there already, and not evaluated (the result is
     * empty).
     */
    prepared?: { folder: string; make?: boolean };
  } = {},
): Promise<WorkerModule> {
  // The Worker's listener exceptions: the bundle's global scope (registered below).
  const dispatch = opts.dispatch ?? workerDispatch();
  // A process of the bundle's own: the real one, but for its version (workerd's for the code's
  // flags), `nextTick`, which is workerd's (its exceptions the Worker's,
  // statewalker/cellb.dev#594), and, given one, its `env`.
  const processKey = opts.nodeCompat ? loadKey("p") : "";
  if (processKey) {
    const g = globalThis as Record<string, unknown>;
    g.__cellsProcesses ??= {};
    (g.__cellsProcesses as Record<string, unknown>)[processKey] = ownProcess({
      env: opts.processEnv && { ...opts.processEnv },
      version:
        opts.processVersion === undefined ? workerdProcessVersion(true, true) : opts.processVersion,
      nextTick: workerNextTick(() => currentWorkerDispatch() ?? dispatch),
      bindAsyncLocalStorage: !!opts.bindAsyncLocalStorageSnapshot,
    });
  }
  // nodejs_compat_v2's global `setImmediate`, when the bundle has the Node globals.
  const nodeGlobals = !!opts.nodeCompat && !opts.hideNodeGlobals;
  // `env` and `exports` of `cloudflare:workers` belong to one Worker: the bundle reads them
  // from its own scope (empty objects for code that has none).
  const scopeKey = opts.scope ? loadKey("s") : "";
  if (opts.scope) {
    const g = globalThis as Record<string, unknown>;
    g.__cellsWorkerScopes ??= {};
    (g.__cellsWorkerScopes as Record<string, unknown>)[scopeKey] = opts.scope;
  }
  // The bundle's own `fetch` (loaded code's globalOutbound, else the internet service: public
  // addresses only unless the host opens more) and its WebSocket clients' internet service…
  const outboundKey = loadKey("o");
  {
    const g = globalThis as Record<string, unknown>;
    g.__cellsOutbound ??= {};
    // Its RequestInit read by the code's flags, as its Request reads one (`cache` refused without
    // cache_option_enabled); refused at its global scope.
    (g.__cellsOutbound as Record<string, unknown>)[outboundKey] = workersFetch(
      outbound ?? nodeWorkerFetch(opts.network),
      opts.requestPolicy,
      opts.scope,
    );
    g.__cellsNetworks ??= {};
    (g.__cellsNetworks as Record<string, unknown>)[outboundKey] = nodeWorkerNetwork(opts.network);
    // …its global scope and listener exceptions…
    g.__cellsDispatches ??= {};
    (g.__cellsDispatches as Record<string, unknown>)[outboundKey] = dispatch;
    // …its `navigator`, whose beacons go through that `fetch`.
    g.__cellsNavigators ??= {};
    (g.__cellsNavigators as Record<string, unknown>)[outboundKey] = navigatorGlobals(
      opts.navigator ?? { global: true, language: true },
      beaconSender(
        (g.__cellsOutbound as Record<string, typeof fetch>)[outboundKey],
        opts.scope?.waitUntil,
      ),
    );
  }
  // …its `Cloudflare`, and how its `import.meta` is made workerd's.
  const cloudflare =
    opts.cloudflare ?? (opts.compatibilityFlags && cloudflareGlobalOf(opts.compatibilityFlags));
  {
    const g = globalThis as Record<string, unknown>;
    if (cloudflare) {
      g.__cellsCloudflares ??= {};
      (g.__cellsCloudflares as Record<string, unknown>)[outboundKey] = cloudflare;
    }
    if (opts.compatibilityFlags) {
      g.__cellsImportMetas ??= {};
      (g.__cellsImportMetas as Record<string, unknown>)[outboundKey] = importMetaShaper(
        opts.compatibilityFlags,
      );
    }
  }
  // …and a bundle-local `console` that also feeds its Tail Workers.
  const consoleKey = logs ? `c${Math.random().toString(36).slice(2)}` : "";
  if (logs) {
    const g = globalThis as Record<string, unknown>;
    g.__cellsConsoles ??= {};
    const registry = g.__cellsConsoles as Record<string, unknown>;
    const real = globalThis.console;
    const wrap =
      (level: "log" | "info" | "warn" | "error" | "debug") =>
      (...args: unknown[]) => {
        logs(level, args);
        real[level](...args);
      };
    registry[consoleKey] = Object.assign(Object.create(real), {
      log: wrap("log"),
      info: wrap("info"),
      warn: wrap("warn"),
      error: wrap("error"),
      debug: wrap("debug"),
    });
  }
  const outDir = mkdtempSync(join(tmpdir(), "cells-worker-"));
  const out = join(outDir, "worker.mjs");
  // The WebAssembly and data files its modules take their bytes from, when they are evaluated.
  const ruleFiles: RuleFiles = {
    files: new Map(),
    take: `globalThis.__cellsRuleFiles[${JSON.stringify(outboundKey)}]`,
  };
  {
    const g = globalThis as Record<string, unknown>;
    g.__cellsRuleFiles ??= {};
    (g.__cellsRuleFiles as Record<string, unknown>)[outboundKey] = (name: string) => {
      const bytes = new Uint8Array(ruleFiles.files.get(name) as Uint8Array);
      ruleFiles.files.delete(name);
      return bytes;
    };
  }
  const cfWorkers = ownModule(import.meta.dirname, "cloudflare-workers");
  // This bundle's `cloudflare:workers`: the runtime's classes plus its own `env` and `exports`.
  // A file of its own beside the bundle, kept out of it so it adds no names to the Worker's scope.
  const workersModule = "./cloudflare-workers.mjs";
  writeFileSync(
    join(outDir, workersModule),
    [
      `export * from ${JSON.stringify(cfWorkers)};`,
      `const scope = globalThis.__cellsWorkerScopes?.[${JSON.stringify(scopeKey)}];`,
      "export const env = scope ? scope.env : {};",
      "export const exports = scope ? scope.exports : {};",
      "export const waitUntil = (p) => scope?.waitUntil(p);",
    ].join("\n"),
  );
  const memory = "modules" in entry ? entry.modules : undefined;
  const options: BuildOptions = {
    entryPoints: [
      memory ? `memory:${(entry as { main: string }).main}` : (entry as { path: string }).path,
    ],
    outfile: out,
    bundle: true,
    format: "esm",
    platform: "neutral",
    // As `celld deploy` resolves packages: workerd's conditions, then `module` and `main` (the
    // neutral platform has no main fields, so a package with only `main` would not resolve).
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["module", "main"],
    target: "es2022",
    logLevel: "silent",
    // nodejs_compat: CommonJS dependencies `require()` Node's built-ins (mime-types requires
    // node:path), as they may under workerd's nodejs_compat. In an ES module bundle esbuild's
    // require shim needs a `require` in scope: vitest's module runner provides one, plain Node
    // does not.
    // Then, the bundle's `import.meta` is made workerd's (after `require`, which needs the file's).
    banner: {
      js: [
        ...(opts.nodeCompat
          ? [
              // One single-quoted string: a shard thread's bundle of this file (node-shards.ts)
              // replaces `import.meta.url` in it with a double-quoted string.
              'import { createRequire as __cellbCreateRequire } from "node:module";\nconst require = __cellbCreateRequire(import.meta.url);',
            ]
          : []),
        ...(opts.compatibilityFlags
          ? [`globalThis.__cellsImportMetas[${JSON.stringify(outboundKey)}](import.meta);`]
          : []),
      ].join("\n"),
    },
    define: {
      ...workersGlobalDefines(),
      // The bundle's own process, through the global object too, as on workerd.
      ...(processKey && !opts.hideNodeGlobals ? PROCESS_GLOBAL_DEFINES : {}),
      ...(opts.hideNodeGlobals ? HIDDEN_NODE_GLOBALS : {}),
      // nodejs_compat_v2's `setImmediate` through the global object is the bundle's, as on
      // workerd: its callbacks' exceptions are the Worker's (statewalker/cellb.dev#594).
      ...(nodeGlobals ? globalObjectDefines("__cellbNodeGlobals", NODE_GLOBAL_OBJECT_NAMES) : {}),
    },
    inject: [
      ownModule(import.meta.dirname, "workers-globals"),
      ...(processKey && !opts.hideNodeGlobals ? ["cellb:process-global"] : []),
      ...(nodeGlobals ? ["cellb:node-globals"] : []),
      ...(logs ? ["cellb:console"] : []),
      "cellb:fetch",
      WORKERS_GLOBAL_ALIASES,
      ...("code" in entry && entry.code ? ["cellb:import-meta"] : []),
    ],
    plugins: [
      {
        name: "cells-modules",
        setup(b) {
          b.onResolve({ filter: /^cellb:global-aliases$/ }, () => ({
            path: "aliases",
            namespace: "cells-global-aliases",
          }));
          b.onLoad({ filter: /.*/, namespace: "cells-global-aliases" }, () => ({
            contents: globalAliasesSource(
              ownModule(import.meta.dirname, "workers-globals"),
              "cellb:fetch",
            ),
            resolveDir: import.meta.dirname,
            loader: "js",
          }));
          b.onResolve({ filter: /^cellb:console$/ }, () => ({
            path: "console",
            namespace: "cells-console",
          }));
          // nodejs_compat on a Node host: `node:*` are the real Node.js modules, except that
          // `node:fs` also reads workerd's `/bundle` (node-compat/bundle-files.ts), and the
          // callbacks of `node:timers` and of the process's `nextTick` are the Worker's.
          if (opts.nodeCompat) {
            if (processKey) {
              // The bundle's own process: the global (a writable property of the global object:
              // PROCESS_GLOBAL_DEFINES), and `node:process` (or "process"), imported or
              // require()d, which an assignment to the global leaves as it is.
              const own = `globalThis.__cellsProcesses[${JSON.stringify(processKey)}]`;
              b.onResolve({ filter: /^cellb:process-global$/ }, () => ({
                path: "global",
                namespace: "cells-process",
              }));
              b.onResolve({ filter: /^(node:)?process$/ }, (a) =>
                a.namespace === "cells-process"
                  ? { path: "node:process", external: true }
                  : { path: "module", namespace: "cells-process" },
              );
              b.onLoad({ filter: /.*/, namespace: "cells-process" }, (a) => ({
                contents:
                  a.path === "global"
                    ? `export const __cellbProcessGlobal = { process: ${own} };`
                    : // CommonJS: require() gets the process itself, and esbuild's ESM interop
                      // reads named imports (env, nextTick, …) from it.
                      `module.exports = ${own};`,
                loader: "js",
              }));
            }
            b.onResolve({ filter: /^(node:)?fs(\/promises)?$/ }, (a) => {
              const name = a.path.replace(/^node:/, "");
              return a.namespace === "cells-fs"
                ? { path: `node:${name}`, external: true }
                : { path: name, namespace: "cells-fs" };
            });
            b.onResolve({ filter: /^cellb:bundle-fs$/ }, () => ({
              path: ownModule(join(import.meta.dirname, "../node-compat"), "bundle-files"),
              external: true,
            }));
            b.onLoad({ filter: /.*/, namespace: "cells-fs" }, (a) => ({
              contents: a.path === "fs" ? FS_OVERLAY : FS_PROMISES_OVERLAY,
              loader: "js",
            }));
            // `node:timers` (or "timers"), imported or require()d; its overlay's own import, and
            // node:timers/promises (whose promises take no callback), are Node's.
            b.onResolve({ filter: /^(node:)?timers$/ }, (a) =>
              a.namespace === "cells-timers"
                ? { path: "node:timers", external: true }
                : { path: "timers", namespace: "cells-timers" },
            );
            b.onResolve({ filter: /^cellb:worker-timers$/ }, () => ({
              path: ownModule(join(import.meta.dirname, "../node-compat"), "worker-timers"),
              external: true,
            }));
            b.onLoad({ filter: /.*/, namespace: "cells-timers" }, () => ({
              contents: TIMERS_OVERLAY,
              loader: "js",
            }));
            b.onResolve({ filter: /^cellb:node-globals$/ }, () => ({
              path: "node-globals",
              namespace: "cells-node-globals",
            }));
            b.onLoad({ filter: /.*/, namespace: "cells-node-globals" }, () => ({
              contents: NODE_GLOBALS_MODULE,
              loader: "js",
            }));
            // `node:module` as an ES module imports it (a CommonJS `require()` gets Node's own).
            b.onResolve({ filter: /^(node:)?module$/ }, (a) =>
              a.namespace === "cells-module" || a.kind === "require-call"
                ? { path: "node:module", external: true }
                : { path: "module", namespace: "cells-module" },
            );
            b.onResolve({ filter: /^cellb:module-check$/ }, () => ({
              path: ownModule(join(import.meta.dirname, "../node-compat"), "module"),
              external: true,
            }));
            b.onResolve({ filter: /^cellb:workerd-require$/ }, () => ({
              path: ownModule(import.meta.dirname, "workerd-require"),
              external: true,
            }));
            b.onResolve({ filter: /^cellb:builtin-namespace$/ }, () => ({
              path: ownModule(import.meta.dirname, "node-builtin-namespace"),
              external: true,
            }));
            b.onResolve({ filter: /^cellb:module-self$/ }, () => ({
              path: "module",
              namespace: "cells-module",
            }));
            // A project's bundle or modules: workerd's createRequire() (statewalker/cellb.dev#558);
            // loaded code keeps Node's.
            const flags = opts.compatibilityFlags;
            b.onLoad({ filter: /.*/, namespace: "cells-module" }, async () => ({
              contents: flags
                ? await workerdModuleOverlay(
                    b,
                    flags,
                    outboundKey,
                    memory ? Object.keys(memory) : undefined,
                  )
                : MODULE_OVERLAY,
              loader: "js",
            }));
            asyncHooksOverlay(b, /^(node:)?async_hooks$/, !!opts.bindAsyncLocalStorageSnapshot);
            b.onResolve({ filter: /^node:/ }, (a) => ({ path: a.path, external: true }));
            // workerd's nodejs_compat also takes the bare names ("path", "fs/promises").
            b.onResolve({ filter: nodeBuiltinName }, (a) => ({
              path: `node:${a.path}`,
              external: true,
            }));
          } else if (opts.nodeAls) {
            // nodejs_als: workerd's node:async_hooks alone (not its bare name), here Node's.
            asyncHooksOverlay(b, /^node:async_hooks$/, !!opts.bindAsyncLocalStorageSnapshot);
          }
          b.onResolve({ filter: /^cellb:compat$/ }, () => ({
            path: "compat",
            namespace: "cells-compat",
          }));
          b.onLoad({ filter: /.*/, namespace: "cells-compat" }, () => ({
            contents: `export const standardBinaryType = ${!!opts.standardBinaryType}; export const pedanticWpt = ${!!opts.pedanticWpt}; export const crossRequestPromises = ${!!opts.crossRequestPromises}; export const closeReasonByteLimit = ${opts.closeReasonByteLimit ?? true}; export const enhancedErrors = ${!!opts.enhancedErrors}; export const requestPolicy = ${JSON.stringify(opts.requestPolicy ?? {})}; export const network = globalThis.__cellsNetworks[${JSON.stringify(outboundKey)}]; export const workerDispatch = globalThis.__cellsDispatches[${JSON.stringify(outboundKey)}]; export const { navigator, Navigator } = globalThis.__cellsNavigators[${JSON.stringify(outboundKey)}]; export const Cloudflare = ((realm) => realm.__cellsCloudflares?.[${JSON.stringify(outboundKey)}] ?? realm.Cloudflare)(globalThis); export const cacheBinding = globalThis.__cellsWorkerScopes?.[${JSON.stringify(scopeKey)}]?.cacheBinding;`,
            loader: "js",
          }));
          b.onResolve({ filter: /^cellb:globals-flags$/ }, () => ({
            path: "globals-flags",
            namespace: "cells-globals-flags",
          }));
          b.onLoad({ filter: /.*/, namespace: "cells-globals-flags" }, () => ({
            contents: globalsFlagsModuleSource(opts.globalsFlags),
            loader: "js",
          }));
          b.onResolve({ filter: /^cellb:fetch$/ }, () => ({
            path: "fetch",
            namespace: "cells-fetch",
          }));
          b.onLoad({ filter: /.*/, namespace: "cells-fetch" }, () => ({
            contents: `export const fetch = globalThis.__cellsOutbound[${JSON.stringify(outboundKey)}];`,
            loader: "js",
          }));
          b.onLoad({ filter: /.*/, namespace: "cells-console" }, () => ({
            contents: `export const console = globalThis.__cellsConsoles[${JSON.stringify(consoleKey)}];`,
            loader: "js",
          }));
          b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: workersModule,
            external: true,
          }));
          b.onResolve({ filter: /^cloudflare:email$/ }, () => ({
            path: ownModule(import.meta.dirname, "cloudflare-email"),
            external: true,
          }));
          // The bundle's own `connect()`: within its internet service, with its project's flags.
          b.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({
            path: "sockets",
            namespace: "cells-sockets",
          }));
          b.onLoad({ filter: /.*/, namespace: "cells-sockets" }, () => ({
            contents: `import { connectWithin } from "cellb:sockets"; import { globalsFlags } from "cellb:globals-flags"; export const connect = connectWithin(globalThis.__cellsNetworks[${JSON.stringify(outboundKey)}], { udpIngress: globalsFlags.udpIngress }, globalThis.__cellsWorkerScopes?.[${JSON.stringify(scopeKey)}]);`,
            loader: "js",
          }));
          b.onResolve({ filter: /^cellb:sockets$/ }, () => ({
            path: ownModule(import.meta.dirname, "cloudflare-sockets"),
            external: true,
          }));
          b.onResolve({ filter: /^cloudflare:workflows$/ }, () => ({
            path: ownModule(import.meta.dirname, "cloudflare-workflows"),
            external: true,
          }));
          b.onResolve({ filter: /^cellb:ws$/ }, () => ({
            path: ownModule(import.meta.dirname, "workers-globals-module"),
            external: true,
          }));
          if (!memory) return;
          const code = "code" in entry ? entry.code : undefined;
          if (code) importMetaPlugin(b, code);
          // The ES modules among them; the others are what workerd makes of CommonJS, text, data.
          const esModules =
            (code && commonJsRequireOf(code).esModules) ?? new Set(Object.keys(memory));
          b.onResolve({ filter: /^memory:/ }, (a) => ({
            path: a.path.slice(7),
            namespace: "memory",
          }));
          b.onResolve({ filter: /^\.{1,2}\// }, (a) => {
            if (a.namespace !== "memory") return undefined;
            const path = new URL(a.path, `file:///${a.importer}`).pathname.slice(1);
            // Not one of the loaded modules: it fails when it runs, as on workerd (missingModule).
            return path in memory
              ? { path, namespace: "memory" }
              : missingModule(a.path, a.importer);
          });
          b.onLoad({ filter: /.*/, namespace: "memory" }, (a) => ({
            // An unbundled project's modules, for its require() (publishedModule).
            contents: opts.compatibilityFlags
              ? publishedModule(memory[a.path], a.path, outboundKey, !esModules.has(a.path))
              : memory[a.path],
            loader: "js",
          }));
          b.onResolve({ filter: /^cellb:modules$/ }, () => ({
            path: "modules",
            namespace: "cells-modules",
          }));
          b.onLoad({ filter: /.*/, namespace: "cells-modules" }, () => ({
            contents:
              (entry as { registry?: string }).registry ??
              "export const importFrom = (s) => import(s);",
            loader: "js",
            // It imports dynamic-import.ts by its path.
            resolveDir: import.meta.dirname,
          }));
          // Anything else loaded code imports: a module's whole name (a URL, say), as workerd names
          // modules, or else a module that throws when it is evaluated (missingModule).
          b.onResolve({ filter: /.*/ }, (a) => {
            if (a.namespace !== "memory") return undefined;
            if (a.path in memory) return { path: a.path, namespace: "memory" };
            return missingModule(a.path, a.importer);
          });
          b.onLoad({ filter: /.*/, namespace: "cells-missing" }, (a) => ({
            contents: a.pluginData as string,
            loader: "js",
          }));
        },
      },
      moduleRulesPlugin(opts.rules, ruleFiles),
    ],
  };
  // A project's bundle, as one file.
  const flags = memory ? undefined : opts.compatibilityFlags;
  const prepared = flags && opts.prepared;
  const keys = [outboundKey, scopeKey, processKey].filter(Boolean);
  const main = (entry as { path: string }).path;
  const key = prepared ? preparedProjectKey(main, opts) : "";
  const taken = prepared && takePrepared(prepared.folder, key, keys, out);
  if (!taken) {
    if (prepared && !prepared.make && holdsPrepared(prepared.folder))
      writeStderr(`cellb: ${prepared.folder} holds another version of the project: bundling it`);
    const started = Date.now();
    let { metafile } = await build({ ...options, metafile: !!prepared });
    let routed = false;
    if (flags) {
      // An `import()` esbuild left to run time gets what workerd serve's one module gets
      // (statewalker/cellb.dev#557).
      const again = await routeBundleImports(options, out, outboundKey, flags, !!prepared);
      if (again) ({ routed, metafile } = again);
      // Its node:module's require() finds the bundle itself (statewalker/cellb.dev#558).
      const text = readFileSync(out, "utf8");
      if (text.includes("__cellsBundleModules"))
        writeFileSync(out, ownBundleModule(text, basename(out), outboundKey));
    }
    if (prepared && metafile) {
      try {
        keepPrepared(prepared.folder, key, keys, out, {
          routed,
          metafile,
          started,
          main,
          held: [...ruleFiles.files.keys()],
        });
      } catch (err) {
        if (prepared.make) throw err;
        writeStderr(`cellb: the prepared bundle is not kept in ${prepared.folder}: ${err}`);
      }
    }
  } else {
    ruleFiles.files = taken.held;
    if (taken.routed && flags) registerBundleImports(out, outboundKey, flags);
  }
  if (prepared?.make) {
    rmSync(outDir, { recursive: true, force: true });
    return {} as WorkerModule;
  }
  // Its top level runs in no request (as workerd's, at startup), even when the code is loaded
  // during one (a Worker Loader's): what it binds there runs in any (core/io-context.ts).
  const module = (await inIoContext(
    undefined,
    () => import(/* @vite-ignore */ out),
  )) as WorkerModule;
  // The microtasks it queued run at its global scope too, before its scope is bound.
  if (opts.scope) await afterMicrotasks();
  return module;
}

/**
 * Routes the `import()` calls esbuild left to run time (a computed specifier) in the bundle at
 * `out` through workerd's resolution for its compiled `flags` (dynamic-import.ts): the bundle, as
 * workerd serve's one module `index.js`, answers for itself; a built-in module workerd registers
 * is the bundle's own instance of it (bundle-builtins.ts: the bundle built once more with them);
 * anything else rejects with workerd's error. A bundle without such calls is left as it is.
 */
async function routeBundleImports(
  options: BuildOptions,
  out: string,
  key: string,
  flags: ReadonlySet<string>,
  metafile: boolean,
): Promise<{ routed: boolean; metafile?: Metafile } | undefined> {
  if (routeComputedImports(readFileSync(out, "utf8"), BUNDLE_IMPORT) === undefined) return;
  const target = `(globalThis.__cellsBundleBuiltins ??= {})[${JSON.stringify(key)}]`;
  const made = await build({
    ...options,
    metafile,
    inject: [...(options.inject ?? []), BUNDLE_BUILTINS],
    plugins: [
      bundleBuiltinsPlugin(registeredBuiltinModules(flags), target),
      ...(options.plugins ?? []),
    ],
  });
  const routed = routeComputedImports(readFileSync(out, "utf8"), BUNDLE_IMPORT);
  if (routed === undefined) return { routed: false, metafile: made.metafile };
  registerBundleImports(out, key, flags);
  writeFileSync(
    out,
    prefixModule(
      routed,
      `const ${BUNDLE_IMPORT} = globalThis.__cellsBundleImports[${JSON.stringify(key)}]((u) => import(u));\n`,
    ),
  );
  return { routed: true, metafile: made.metafile };
}

/** How the routed `import()` calls of the bundle at `out` are answered (routeBundleImports). */
function registerBundleImports(out: string, key: string, flags: ReadonlySet<string>): void {
  const g = globalThis as Record<string, unknown>;
  g.__cellsBundleImports ??= {};
  (g.__cellsBundleImports as Record<string, unknown>)[key] = (
    load: (url: string) => Promise<unknown>,
  ) => {
    const resolve = workerdDynamicImport(flags, {
      modules: ["index.js"],
      load: () => load(pathToFileURL(out).href),
      builtin: (spec) => {
        const own = (
          g.__cellsBundleBuiltins as Record<string, Record<string, () => Promise<unknown>>>
        )?.[key]?.[spec];
        return own ? own() : load(spec);
      },
    });
    // `import(specifier, options)`: workerd's resolution reads the specifier alone.
    return (specifier: unknown) => resolve(specifier);
  };
}

/**
 * All that decides the text of the bundle of the project's `main` at `path`, but its files: the
 * options (each unless it is known to stay out of the text, in the realm's registries), this
 * CellB and its esbuild.
 */
function preparedProjectKey(path: string, opts: NonNullable<Parameters<typeof bundleWorker>[3]>) {
  const {
    scope,
    dispatch: _dispatch,
    cloudflare: _cloudflare,
    network: _network,
    navigator: _navigator,
    processEnv: _processEnv,
    processVersion: _processVersion,
    prepared: _prepared,
    compatibilityFlags,
    ...text
  } = opts;
  return JSON.stringify([
    [BUILD_ID, import.meta.dirname, esbuildVersion, path],
    [!!scope, [...(compatibilityFlags ?? [])].sort()],
    Object.entries(text).sort(([a], [b]) => (a < b ? -1 : 1)),
  ]);
}

/**
 * Takes `filter`'s `node:async_hooks` to Node's own module as workerd's (workerAsyncHooks): its
 * `AsyncLocalStorage` with workerd's methods and, with `bindToRequest`
 * (`bind_asynclocalstorage_snapshot_to_request`), workerd's request binding, `AsyncResource` too;
 * the rest as it is; imported or require()d alike.
 */
function asyncHooksOverlay(b: PluginBuild, filter: RegExp, bindToRequest: boolean): void {
  asyncHooksModule(b, bindToRequest, true);
  b.onResolve({ filter }, () => ({ path: "async_hooks", namespace: "cells-als" }));
}

/**
 * The module `asyncHooksOverlay` takes `node:async_hooks` to (`{ path: "async_hooks", namespace:
 * "cells-als" }`), registered before any other resolution of the build. `external`: whether it
 * imports CellB's own module (a bundle on the host) or bundles it in (a loaded Worker's thread).
 */
function asyncHooksModule(b: PluginBuild, bindToRequest: boolean, external: boolean): void {
  b.onResolve({ filter: /^node:async_hooks$/, namespace: "cells-als" }, () => ({
    path: "node:async_hooks",
    external: true,
  }));
  const own = ownModule(join(import.meta.dirname, "../node-compat"), "request-bound-async-hooks");
  b.onResolve({ filter: /^cellb:async-hooks$/ }, () => ({ path: own, external }));
  b.onLoad({ filter: /.*/, namespace: "cells-als" }, () => ({
    contents: [
      'import * as hooks from "node:async_hooks";',
      'import { workerAsyncHooks } from "cellb:async-hooks";',
      'export * from "node:async_hooks";',
      `const own = workerAsyncHooks(hooks, ${bindToRequest});`,
      "export const AsyncLocalStorage = own.AsyncLocalStorage;",
      "export const AsyncResource = own.AsyncResource;",
      "export default own.module;",
    ].join("\n"),
    loader: "js",
    resolveDir: import.meta.dirname,
  }));
}

/** esbuild `define`s that take nodejs_compat_v2's globals away from a bundle (hideNodeGlobals). */
const HIDDEN_NODE_GLOBALS = Object.fromEntries(NODE_COMPAT_GLOBALS.map((n) => [n, "undefined"]));

/** Worker Loader on Node: compiles `WorkerCode.modules` with esbuild (as celld compiles loaded code). */
export const nodeModuleLoader: ModuleLoader = async (id, loaded, logs) => {
  const code = await compileWasmModules(loaded);
  const outbound = outboundFetch(code);
  const { modules, registry } = loadedModuleTexts(code);
  // `env` and `exports` of the loaded code's `cloudflare:workers` are its own (WorkerCode.env).
  const env = code.env ?? {};
  const scope = workerScope(env);
  // The project's internet service, when the loader gave its own as the default globalOutbound.
  const network = (
    code.globalOutbound as { [NETWORK_OPTIONS]?: NetworkOptions } | null | undefined
  )?.[NETWORK_OPTIONS];
  // Loaded code has its own compatibility date and flags (WorkerCode), not the loader's.
  const own = loadedCompat(code);
  const ws = webSocketFlagsOf(own);
  const flags = compileCompatibilityFlags(own.compatibility_date, own.compatibility_flags);
  const entry = { modules, main: code.mainModule, registry, code };
  // Its listeners' exceptions, its rejections and its I/O contexts are its own, by its own flags,
  // from its module's evaluation on, though it runs in this realm (statewalker/cellb.dev#600).
  const events = loadedWorkerEvents(own, id);
  const module = (await events.evaluate(() =>
    bundleWorker(entry, logs, outbound, {
      dispatch: events.dispatch,
      scope,
      network,
      // Its own `Cloudflare`, not the realm's (statewalker/cellb.dev#559).
      cloudflare: cloudflareGlobalOf(flags),
      nodeCompat: nodeCompatModules(own),
      // nodejs_als alone: its node:async_hooks (statewalker/cellb.dev#595).
      nodeAls: hasNodeAls(own),
      bindAsyncLocalStorageSnapshot: bindsAsyncLocalStorageSnapshot(own),
      hideNodeGlobals: !nodeCompatGlobals(own),
      standardBinaryType: ws.standardBinaryType,
      pedanticWpt: ws.pedanticWpt,
      closeReasonByteLimit: ws.reasonByteLimit,
      crossRequestPromises: handlesCrossRequestPromises(own),
      enhancedErrors: ws.enhancedErrors,
      requestPolicy: requestPolicyOf(own),
      processVersion: processVersionOf(own),
    }),
  )) as Record<string, unknown>;
  setLoadedEventScope(module, events.event);
  scope.bind({ env, exports: ctxExports(module, env, {}, undefined, ws.enhancedErrors) });
  return module;
};

/** Loads the wrangler project in `dir` on Node, from its sources or a `cellb build` folder. */
export async function loadNodeProject(
  dir: string,
  hostOptions: Omit<ProjectHost, "loadModules"> &
    Partial<Pick<ProjectHost, "loadModules">> & {
      /** `"own"`: the project's text vars in a `process` of its own, not the real one. */
      processEnv?: "shared" | "own";
      /**
       * The directory `openSql` keeps the cells' files in: facets of loaded code (Worker Loader
       * classes, run in their isolate) keep theirs there too. None: temporary files.
       */
      dataDir?: string;
      /** The folder the project's bundle is kept in between loads (prepared-project.ts). */
      prepared?: string;
    },
): Promise<ProjectRuntime & { config: WranglerConfig }> {
  const { processEnv: processEnvMode, dataDir, prepared, ...host } = hostOptions;
  const config = readWranglerConfig(dir);
  checkRunnableConfig(config);
  const nodeCompat = hasNodeCompat(config);
  // workerd's warnings about the Worker's code (a listener returning a value) go to the
  // process's inspector, as workerd's go to its own (statewalker/cellb.dev#601).
  warnThroughInspector();
  // The Worker's listener exceptions, shared by its bundle's globals and its runtime.
  const dispatch = workerDispatch({
    policy: dispatchExceptionPolicyOf(config),
    name: config.name ?? "worker",
    // Its code's `globalThis`, whose `on<type>` properties its global scope's dispatches call
    // (statewalker/cellb.dev#598): the realm's, which the projects of a process share.
    handlers: globalThis,
  });
  // The module reads `env` from `cloudflare:workers` while it is evaluated, before the
  // runtime exists: until then the scope holds the configuration's vars (and `ai`).
  const scope = workerScope(loadTimeEnv(config, host.ai));
  // A bundle built elsewhere for cellb (cellbHostModule: webrun-bundler in a browser, say) reads
  // the runtime from globals, as in the browser realm: set them here too, so the same bundle
  // runs on Node. (One such project per process: the globals are the process's.)
  installHostModuleGlobals(scope);
  // As the browser host: nodejs_compat fills process.env with the text vars (from compatibility
  // date 2025-04-01). Node shares its real process with the Worker, so they land there, unless
  // the project gets a process of its own (several projects in one process: the fragment host).
  const ownEnv = nodeCompat && processEnvMode === "own";
  const textVars = populatesProcessEnv(config) ? processEnvOf(config) : {};
  if (!ownEnv) for (const [k, v] of Object.entries(textVars)) process.env[k] ??= v;
  // The project's own `Cloudflare` (its compiled flags), which its code reads by name; the realm's
  // global is the last project's loaded.
  const compatibilityFlags = compatibilityFlagsOf(config);
  const cloudflare = cloudflareGlobalOf(compatibilityFlags);
  setRealmCloudflare(cloudflare);
  const module = config.main
    ? await bundleWorker(projectEntry(dir, config), undefined, undefined, {
        ...projectBundleOptions(config),
        cloudflare,
        navigator: navigatorFlagsOf(config),
        scope,
        dispatch,
        ...(prepared ? { prepared: { folder: prepared } } : {}),
        network: host.network,
        ...(ownEnv ? { processEnv: textVars } : {}),
        processVersion: processVersionOf(config),
      })
    : ({ default: {} } as WorkerModule);
  const assetFiles = config.assets?.directory
    ? readAssetDirectory(resolve(dir, config.assets.directory))
    : undefined;
  const project = createProjectRuntime(config, module, {
    bindings: await loadProjectBindings(config),
    loadModules: nodeModuleLoader,
    // own realm, as celld; facets logged like the root's
    isolatedModules: nodeIsolatedLoader(() => host.storage, dataDir),
    assetFiles,
    // The host's diagnostics go to stderr, as workerd serve prints them (not the console a
    // Worker's logs go through).
    log: writeStderr,
    ...host,
    dispatch,
    workerFetch: host.workerFetch ?? nodeWorkerFetch(host.network),
  });
  scope.bind(project.runtime);
  return { ...project, config };
}

/** What the configuration says of its bundle's text: the same for a load and for prepareProject. */
function projectBundleOptions(config: WranglerConfig) {
  const { standardBinaryType, pedanticWpt, reasonByteLimit } = webSocketFlagsOf(config);
  return {
    compatibilityFlags: compatibilityFlagsOf(config),
    nodeCompat: hasNodeCompat(config),
    nodeAls: hasNodeAls(config),
    bindAsyncLocalStorageSnapshot: bindsAsyncLocalStorageSnapshot(config),
    standardBinaryType,
    pedanticWpt,
    crossRequestPromises: handlesCrossRequestPromises(config),
    closeReasonByteLimit: reasonByteLimit,
    enhancedErrors: enhancedErrorSerialization(config),
    globalsFlags: workerGlobalsFlagsOf(config),
    requestPolicy: redirectsOf(config),
    rules: config.rules,
  };
}

/**
 * Bundles the project in `dir` (`wrangler.json(c)` and its `main`) into the folder `prepared`
 * without running it, so that the first `loadProject(dir, { prepared })` finds it done: a step of
 * a container image's build, say. Nothing to do when the folder holds the project as it is, or for
 * a project without a `main` or with `no_bundle`.
 */
export async function prepareProject(dir: string, options: { prepared: string }): Promise<void> {
  const config = readWranglerConfig(resolve(dir));
  checkRunnableConfig(config);
  if (!config.main || config.no_bundle) return;
  await bundleWorker({ path: resolve(dir, config.main) }, undefined, undefined, {
    ...projectBundleOptions(config),
    scope: workerScope({}),
    prepared: { folder: resolve(options.prepared), make: true },
  });
}

/**
 * What bundleWorker builds of the project in `dir`: its `main`, bundled; or with `no_bundle`, its
 * modules one by one, as workerd serve loads them (node-unbundled.ts, statewalker/cellb.dev#560).
 */
function projectEntry(dir: string, config: WranglerConfig): Parameters<typeof bundleWorker>[0] {
  if (!config.no_bundle) return { path: resolve(dir, config.main as string) };
  const code = unbundledWorkerCode(dir, config);
  const { modules, registry } = loadedModuleTexts(code);
  return { modules, main: code.mainModule, registry, code };
}

/**
 * Reads an assets directory into "/path" → bytes and mtime (what `celld deploy` uploads; the
 * mtime, to the nanosecond, is what workerd's ETag hashes).
 */
export function readAssetDirectory(
  root: string,
): Map<string, { bytes: Uint8Array; modified: bigint }> {
  const files = new Map<string, { bytes: Uint8Array; modified: bigint }>();
  const walk = (dir: string, prefix: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const stats = statSync(full, { bigint: true });
      if (stats.isDirectory()) walk(full, `${prefix}${name}/`);
      else
        files.set(`${prefix}${name}`, {
          bytes: new Uint8Array(readFileSync(full)),
          modified: stats.mtimeNs,
        });
    }
  };
  walk(root, "/");
  return files;
}

/**
 * `celld d1 migrations apply DATABASE` for a Node-hosted project: reads
 * `migrations_dir` (default "migrations") of the `d1_databases` entry and applies what is new.
 */
export async function applyNodeD1Migrations(
  dir: string,
  runtime: { env: Record<string, unknown> },
  database: string,
) {
  const config = readWranglerConfig(dir);
  const d1 = config.d1_databases?.find(
    (d) => d.database_name === database || d.binding === database,
  );
  if (!d1) throw new Error(`no d1_databases entry named ${database}`);
  const mdir = resolve(dir, (d1 as { migrations_dir?: string }).migrations_dir ?? "migrations");
  const files: [string, string][] = existsSync(mdir)
    ? readdirSync(mdir).map((f) => [f, readFileSync(join(mdir, f), "utf8")])
    : [];
  return applyD1Migrations(
    runtime.env[d1.binding] as never,
    files,
    (d1 as { migrations_table?: string }).migrations_table ?? "d1_migrations",
  );
}

/**
 * Loaded Workers in worker threads (one realm each), like celld's isolates. The code is
 * bundled with esbuild (cloudflare:workers bundled in) and imported in the thread from a
 * data: URL; Durable Object classes for facets still load in this realm.
 */
let isolateEntry: Promise<string> | undefined;
/**
 * The Workers globals a loaded Worker's bundle reads from its isolate's thread (node-entry.ts):
 * workerd's Headers, Request, Response and fetch() (statewalker/cellb.dev#530), substituted for
 * the thread's own, which keep the host's bytes, and its AbortController and AbortSignal.
 */
/** workerd's event targets and global scope functions (core/dispatch-exceptions.ts). */
const ISOLATE_EVENT_GLOBALS = [
  "EventTarget",
  "AbortController",
  "AbortSignal",
  "MessageChannel",
  "ErrorEvent",
  "addEventListener",
  "removeEventListener",
  "dispatchEvent",
  "reportError",
  "queueMicrotask",
] as const;
const ISOLATE_GLOBALS = ["Headers", "Request", "Response", "fetch", ...ISOLATE_EVENT_GLOBALS];
/**
 * The module of those globals for code whose Request and fetch flags are `policy`
 * (`requestPolicyOf`, its own date and flags): its `Request`, `Response` and `fetch()` read
 * methods, cache modes (a RequestInit's `cache` refused without `cache_option_enabled`),
 * `redirect: "error"` and bodies by them, as workerd's; its event globals are the isolate's
 * (node-entry.ts), whose listeners' exceptions follow its own flags.
 */
const isolateGlobalsModule = (policy: RedirectPolicy, flags: readonly string[]) =>
  `const g = globalThis.__cellsIsolateGlobals; const p = ${JSON.stringify(policy)}; export const Headers = g.Headers, Request = g.requestClassOf(p), Response = g.responseClassOf(p), fetch = g.fetchOf(p), ${ISOLATE_EVENT_GLOBALS.map((n) => `${n} = g.${n}`).join(", ")}, Cloudflare = g.cloudflareOf(${JSON.stringify(flags)}); ${SELF_GLOBAL_SOURCE} ${ownGlobalsSource(["self"])}`;
const ISOLATE_GLOBAL_DEFINES = {
  ...Object.fromEntries(
    ISOLATE_GLOBALS.flatMap((n) => [
      [`globalThis.${n}`, n],
      [`self.${n}`, n],
    ]),
  ),
  // `self`, the thread's global scope (statewalker/cellb.dev#581), through the global object.
  ...ownGlobalDefines(["self"]),
};

/**
 * workerd's environment variable of the memory limit, in MiB, of the loaded Workers whose loader
 * sets none (`worker_loaders[].limits.memory_mb`); without it, or 0, they have none.
 */
function isolateMemoryMb(): number {
  const name = "WORKERD_ISOLATE_MEMORY_MB";
  const value = process.env[name];
  if (!value) return 0;
  checkMemoryMb(name, Number(value));
  return Number(value);
}

let loopsStoppable = false;
/**
 * Node.js 24's V8 unrolls loops without their interrupt check: `terminate()` never stops a loop
 * such as `for (;;) kept.push(new Array(1000).fill(0))`, and one that fills the heap aborts the
 * process instead of ending its thread. So no code of this process has its loops unrolled once it runs loaded Workers.
 */
function keepLoopsStoppable(): void {
  if (loopsStoppable) return;
  loopsStoppable = true;
  setFlagsFromString("--no-turboshaft-loop-unrolling");
}

/**
 * The heap of the thread of a loaded Worker with a memory limit. V8 counts garbage only by
 * collecting it, which nothing outside a busy thread can ask for, so code that never yields ends by
 * this heap: V8 collects, and if that does not help Node ends the thread. The room above the limit
 * holds one large allocation (a Map's table that grows, `new Array(n).fill()`), without which V8
 * aborts the process. The young generation is small, since what survives of it must fit in what
 * Node adds as it ends the thread. (statewalker/cellb.dev#687.)
 */
const HEAP_ROOM_MB = 512;
const YOUNG_GENERATION_MB = 8;
/** ArrayBuffers and Wasm memories are outside the heap: read this often (ms), and ended past the
 * limit by more than the garbage V8 lets them keep. */
const EXTERNAL_WATCH_MS = 25;
const EXTERNAL_ROOM_MB = 256;

/** `--max-old-space-size` of this process, in MiB; 0, none. */
function heapFlag(): number {
  const options = [process.env.NODE_OPTIONS ?? "", ...process.execArgv].join(" ");
  const flags = [...options.matchAll(/--max[-_]old[-_]space[-_]size[= ](\d+)/g)];
  return Number(flags.at(-1)?.[1] ?? 0);
}

let limitFlagsSet = false;
/**
 * `resourceLimits` of a loaded Worker's thread. A `--max-old-space-size` of the process wins over
 * them in V8: it is taken back as the first limit is set (this process has its heap already), and
 * given to the other threads of loaded Workers as their own.
 */
function heapLimits(memoryMb: number): ResourceLimits | undefined {
  const flag = heapFlag();
  if (!memoryMb) return flag ? { maxOldGenerationSizeMb: flag } : undefined;
  if (!limitFlagsSet) {
    limitFlagsSet = true;
    if (flag) setFlagsFromString("--max-old-space-size=0");
    setFlagsFromString("--expose-gc"); // for the threads' own check (isolate/node-entry.ts)
  }
  return {
    maxOldGenerationSizeMb: memoryMb + HEAP_ROOM_MB,
    maxYoungGenerationSizeMb: YOUNG_GENERATION_MB,
  };
}

/** Calls `over` once the ArrayBuffers and Wasm memories of `port`'s thread exceed `memoryMb`. */
function watchExternalMemory(port: NodeWorker, memoryMb: number, over: () => void): void {
  // Node.js 22.16 and later; before, only the end of a call is checked.
  if (typeof port.getHeapStatistics !== "function") return;
  const most = (memoryMb + EXTERNAL_ROOM_MB) * 2 ** 20;
  let timer: ReturnType<typeof setInterval> | undefined;
  // Not before: a thread that is starting may never answer.
  port.once("online", () => {
    let checking = false;
    let last = 0;
    timer = setInterval(async () => {
      const { active } = port.performance.eventLoopUtilization();
      if (checking || active - last < 1) return; // idle since: nothing was allocated
      last = active;
      checking = true;
      try {
        // The thread answers from the middle of a loop too.
        if ((await port.getHeapStatistics()).external_memory > most) over();
      } catch {
        // The thread ended.
      }
      checking = false;
    }, EXTERNAL_WATCH_MS);
    timer.unref();
  });
  port.once("exit", () => clearInterval(timer));
}

export function nodeIsolatedLoader(
  storage?: () => CellStorage | undefined,
  /** The project's data directory: facets of loaded code keep their files there (#438). */
  dataDir?: string,
): ModuleLoader {
  return isolatedModuleLoader({
    storage,
    dataDir,
    ready: () => (isolateEntry ??= buildIsolateEntry()),
    // Bun's threads neither take these heap limits nor count their ArrayBuffers.
    defaultMemoryMb: process.versions.bun ? undefined : isolateMemoryMb,
    spawn: (_id, memoryMb) => {
      keepLoopsStoppable();
      const port = new NodeWorker(new URL(`file://${isolateEntryPathSync()}`), {
        resourceLimits: heapLimits(memoryMb),
      });
      port.unref(); // an idle isolate never keeps the process alive
      // Node ends the process on an `error` event nobody listens to: a thread out of memory
      // (statewalker/cellb.dev#686). `exit` follows it, once the thread and its files are gone.
      let error: Error | undefined;
      port.on("error", (e) => {
        error ??= e instanceof Error ? e : new Error(String(e));
        if (memoryMb && (error as { code?: string }).code === "ERR_WORKER_OUT_OF_MEMORY")
          error = new Error(MEMORY_LIMIT_EXCEEDED);
      });
      if (memoryMb)
        watchExternalMemory(port, memoryMb, () => {
          error ??= new Error(MEMORY_LIMIT_EXCEEDED);
          void port.terminate();
        });
      const ended = new Promise<Error>((resolve) => {
        port.once("exit", (code) =>
          resolve(error ?? new Error(`its thread exited with code ${code}`)),
        );
      });
      return {
        port: port as unknown as PortLike,
        ended,
        terminate: () => port.terminate().catch(() => {}),
      };
    },
    prepare: async (_id, loaded) => {
      isolateEntry ??= buildIsolateEntry();
      const [code] = await Promise.all([compileWasmModules(loaded), isolateEntry]);
      const texts = moduleTexts(code);
      // Its own compatibility date and flags decide its globals: nodejs_compat_v2's, and how its
      // Request, Response and fetch() read their inits. They are part of what is prepared.
      const own = loadedCompat(code);
      const bindsAls = bindsAsyncLocalStorageSnapshot(own);
      const compat = {
        nodeGlobals: nodeCompatGlobals(own),
        // Its Node.js modules, the thread's own: every one under nodejs_compat, node:async_hooks
        // alone under nodejs_als, else none, as on workerd (statewalker/cellb.dev#595).
        nodeModules: nodeModulesOf(own),
        requestPolicy: requestPolicyOf(own),
        // Its `Cloudflare` and its modules' `import.meta` (statewalker/cellb.dev#559).
        flags: [...compileCompatibilityFlags(own.compatibility_date, own.compatibility_flags)],
      };
      const key = preparedCacheKey(code.mainModule, {
        ...texts,
        "\0compat": JSON.stringify(compat),
      });
      const place = { disk: !hasWasm(code) };
      const cached = preparedCode().get(key, place);
      countPrepared(cached === undefined);
      if (cached !== undefined) return { source: cached, wasm: wasmModulesOf(code) };
      const { modules, registry } = loadedModuleTexts(code, texts);
      const out = await build({
        entryPoints: [`memory:${code.mainModule}`],
        write: false,
        bundle: true,
        format: "esm",
        platform: "neutral",
        target: "es2022",
        logLevel: "silent",
        define: {
          ...ISOLATE_GLOBAL_DEFINES,
          ...(compat.nodeGlobals ? {} : HIDDEN_NODE_GLOBALS),
        },
        inject: ["cellb:isolate-globals", "cellb:import-meta"],
        plugins: [
          {
            name: "isolate-modules",
            setup(b) {
              b.onResolve({ filter: /^cellb:isolate-globals$/ }, () => ({
                path: "globals",
                namespace: "isolate-globals",
              }));
              b.onLoad({ filter: /.*/, namespace: "isolate-globals" }, () => ({
                contents: isolateGlobalsModule(compat.requestPolicy, compat.flags),
                loader: "js",
              }));
              importMetaPlugin(b, code);
              // The loaded Worker is its thread's own: `env` and `exports` are the scope
              // serveIsolate keeps for it.
              b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
                path: "cloudflare:workers",
                namespace: "isolate-workers",
              }));
              b.onLoad({ filter: /.*/, namespace: "isolate-workers" }, () => ({
                contents: [
                  // cloudflare-workers.js in the published package (dist/), .ts in the sources.
                  `export * from ${JSON.stringify(ownModule(import.meta.dirname, "cloudflare-workers"))};`,
                  "export const env = globalThis.__cellsProjectScope.env, exports = globalThis.__cellsProjectScope.exports, waitUntil = (p) => globalThis.__cellsProjectScope.waitUntil(p);",
                ].join("\n"),
                loader: "js",
                resolveDir: import.meta.dirname,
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
              b.onResolve({ filter: /^memory:/ }, (a) => ({
                path: a.path.slice(7),
                namespace: "memory",
              }));
              b.onResolve({ filter: /^\.{1,2}\// }, (a) => {
                if (a.namespace !== "memory") return undefined;
                const path = new URL(a.path, `file:///${a.importer}`).pathname.slice(1);
                // Not one of the loaded modules: it fails when it runs, as on workerd (missingModule).
                return path in modules
                  ? { path, namespace: "memory" }
                  : missingModule(a.path, a.importer);
              });
              b.onLoad({ filter: /.*/, namespace: "memory" }, (a) => ({
                contents: modules[a.path],
                loader: "js",
              }));
              b.onResolve({ filter: /^cellb:modules$/ }, () => ({
                path: "modules",
                namespace: "cells-modules",
              }));
              b.onLoad({ filter: /.*/, namespace: "cells-modules" }, () => ({
                contents: registry,
                loader: "js",
                // It imports dynamic-import.ts by its path.
                resolveDir: import.meta.dirname,
              }));
              // node:* are the isolate thread's Node.js modules, by the loaded code's own flags; a
              // module of the code's own of that name comes first, as on workerd.
              // Its node:async_hooks as workerd's (workerAsyncHooks: its methods, and by its own
              // bind_asynclocalstorage_snapshot_to_request its binding), bundled in.
              if (compat.nodeModules !== "none") asyncHooksModule(b, bindsAls, false);
              const external = (a: { path: string; namespace: string }) => {
                if (a.namespace !== "memory" || a.path in modules) return undefined;
                const name = a.path.startsWith("node:") ? a.path : `node:${a.path}`;
                return name === "node:async_hooks"
                  ? { path: "async_hooks", namespace: "cells-als" }
                  : { path: name, external: true };
              };
              if (compat.nodeModules === "all") {
                b.onResolve({ filter: /^node:/ }, external);
                // workerd's nodejs_compat also takes the bare names ("path", "fs/promises").
                b.onResolve({ filter: nodeBuiltinName }, external);
              } else if (compat.nodeModules === "async_hooks")
                b.onResolve({ filter: /^node:async_hooks$/ }, external);
              // Anything else loaded code imports: a module's whole name (a URL, say), as workerd names
              // modules, or else a module that throws when it is evaluated (missingModule).
              b.onResolve({ filter: /.*/ }, (a) => {
                if (a.namespace !== "memory") return undefined;
                if (a.path in modules) return { path: a.path, namespace: "memory" };
                return missingModule(a.path, a.importer);
              });
              b.onLoad({ filter: /.*/, namespace: "cells-missing" }, (a) => ({
                contents: a.pluginData as string,
                loader: "js",
              }));
            },
          },
        ],
      });
      // Its stack frames name the main module (as workerd's do), not the whole bundle as the
      // data: URL it is imported from: a stack too long loses an error's name and properties on
      // its way to the host (webrun-http-streams keeps the message alone).
      const source = `${out.outputFiles[0].text}//# sourceURL=${code.mainModule.replace(/\s/g, "%20")}\n`;
      preparedCode().put(key, source, place);
      // Compiled wasm modules travel beside the source (a worker thread takes them as they are).
      return { source, wasm: wasmModulesOf(code) };
    },
  });
}

let isolateEntryFile = "";
function isolateEntryPathSync(): string {
  if (!isolateEntryFile) throw new Error("isolate entry not built yet");
  return isolateEntryFile;
}
async function buildIsolateEntry(): Promise<string> {
  // The published package's own bundle (isolate-entry.ts); the sources are bundled here, once.
  const prebuilt = prebuiltIsolateEntry(join(import.meta.dirname, "../isolate"));
  if (prebuilt) {
    isolateEntryFile = prebuilt;
    return prebuilt;
  }
  const file = join(mkdtempSync(join(tmpdir(), "cells-isolate-")), "isolate.mjs");
  await bundleIsolateEntry(file);
  isolateEntryFile = file;
  return file;
}

/** The globals `@statewalker/cellb/host-modules` bundles read (see host-modules.ts). */
function installHostModuleGlobals(scope: WorkerScope): void {
  const g = globalThis as Record<string, unknown>;
  g.__cellsProjectScope = scope;
  g.__cellsWorkersModule ??= workersClasses;
  // node:* from Node itself (the browser realm gives cellb's polyfills).
  g.__cellsNodeModules ??= new Proxy(
    {},
    { get: (_t, k) => (typeof k === "string" ? requireBuiltin(k) : undefined) },
  );
}
const requireBuiltin = createRequire(import.meta.url);

/**
 * A view of Node's process whose `version` and `versions` are `version`'s (none for `null`),
 * whose `nextTick` is `nextTick` (workerd's, statewalker/cellb.dev#594), whose
 * `getBuiltinModule("node:async_hooks")` is the bundle's module (statewalker/cellb.dev#596) and,
 * given one, whose `env` is `env`: everything else reads and writes the real one, so `cwd()` and
 * the event emitter behave as they do. The Worker may assign its own.
 */
function ownProcess(opts: {
  env?: Record<string, string>;
  version: ProcessVersion;
  nextTick: (callback: unknown, ...args: unknown[]) => void;
  /** The bundle's bind_asynclocalstorage_snapshot_to_request (its `node:async_hooks`). */
  bindAsyncLocalStorage: boolean;
}): NodeJS.Process {
  const { env, version } = opts;
  // `getBuiltinModule("node:async_hooks")` gives the module the bundle imports, as on workerd
  // (its default export): workerd's AsyncLocalStorage, not Node's (statewalker/cellb.dev#596).
  const getBuiltinModule = (id: string) =>
    id === "node:async_hooks" || id === "async_hooks"
      ? workerAsyncHooks(process.getBuiltinModule("node:async_hooks"), opts.bindAsyncLocalStorage)
          .module
      : process.getBuiltinModule(id);
  // The bundle's own properties; a key mapped to `absent` reads as none.
  const absent = Symbol("absent");
  const own = new Map<string | symbol, unknown>([
    ["version", version ? version.version : absent],
    ["versions", version ? version.versions : absent],
    ["nextTick", opts.nextTick],
    ["getBuiltinModule", getBuiltinModule],
  ]);
  if (env) own.set("env", env);
  const present = (key: string | symbol) => own.has(key) && own.get(key) !== absent;
  return new Proxy(process, {
    get: (target, key) =>
      own.has(key) ? (present(key) ? own.get(key) : undefined) : Reflect.get(target, key, target),
    set: (target, key, value) => {
      if (own.has(key)) own.set(key, value);
      else Reflect.set(target, key, value, target);
      return true;
    },
    has: (target, key) => (own.has(key) ? present(key) : Reflect.has(target, key)),
    deleteProperty: (target, key) =>
      own.has(key) ? (own.set(key, absent), true) : Reflect.deleteProperty(target, key),
    ownKeys: (target) =>
      Reflect.ownKeys(target)
        .filter((key) => !own.has(key) || present(key))
        .concat([...own.keys()].filter((key) => present(key) && !Reflect.has(target, key))),
    getOwnPropertyDescriptor: (target, key) =>
      own.has(key)
        ? present(key)
          ? { value: own.get(key), writable: true, enumerable: true, configurable: true }
          : undefined
        : Reflect.getOwnPropertyDescriptor(target, key),
  });
}
