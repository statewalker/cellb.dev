import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Worker as NodeWorker } from "node:worker_threads";
import { build, type PluginBuild } from "esbuild";
import { applyD1Migrations } from "../bindings/d1-migrations.js";
import { loadedWorkerEvents } from "../bindings/loaded-worker-events.js";
import {
  analyzeModule,
  exportNamesByModule,
  IMPORT_FROM,
  type ModuleExports,
  prefixModule,
  RESOLVE_MODULE_NAME_SOURCE,
} from "../bindings/module-registry.js";
import {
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
import { NETWORK_OPTIONS, type NetworkOptions } from "../core/network.js";
import type { WorkerModule } from "../core/runtime.js";
import { setRealmCloudflare } from "../core/workerd-extensions.js";
import { isolatedModuleLoader } from "../isolate/host.js";
import type { PortLike } from "../isolate/protocol.js";
import { workerAsyncHooks } from "../node-compat/request-bound-async-hooks.js";
import type { CellStorage } from "../ports.js";
import { BUILD_ID } from "../version.js";
import { type RedirectPolicy, workersFetch } from "../ws/workers-fetch.js";
import * as workersClasses from "./cloudflare-workers.js";
import { importMetaShaper } from "./import-meta.js";
import { bundleIsolateEntry, prebuiltIsolateEntry } from "./isolate-entry.js";
import { parseJsonc } from "./jsonc.js";
import { type ModuleRule, moduleRulesPlugin } from "./module-rules.js";
import { nodeWorkerFetch, nodeWorkerNetwork } from "./node-network.js";
import { warnThroughInspector } from "./node-runtime-warnings.js";
import { ownModule } from "./own-module.js";
import {
  countPrepared,
  type PreparedCache,
  preparedCache,
  preparedCacheDir,
  preparedCacheKey,
} from "./prepared-cache.js";
import {
  globalsFlagsModuleSource,
  type WorkerGlobalsFlags,
  workerGlobalsFlagsOf,
} from "./worker-globals-flags.js";
import { type WorkerScope, workerScope } from "./worker-scope.js";
import {
  GLOBAL_TIMERS_SOURCE,
  globalObjectDefines,
  globalObjectSource,
  TIMER_GLOBAL_NAMES,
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
 * `__cellbNodeGlobals`, which Worker code reads `setImmediate` and `process` through the global
 * object as (`nodeGlobalObjectDefines`).
 */
const NODE_GLOBAL_OBJECT_NAMES = ["setImmediate", "process"];
const NODE_GLOBALS_MODULE = `import { workerSetImmediate } from "cellb:worker-timers";
import { process } from "cellb:process-global";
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

/** Each module of loaded code as ES module text, as it was given (moduleText). */
function moduleTexts(code: WorkerCode): Record<string, string> {
  const texts: Record<string, string> = {};
  const names = new Set(Object.keys(code.modules));
  for (const [name, m] of Object.entries(code.modules)) texts[name] = moduleText(m, name, names);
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
    // One parse per module: the import() calls to route, and the exports the registry lists.
    const analysis = analyzeModule(text, name);
    exports.set(name, analysis?.exports ?? { names: [], stars: [] });
    const routed = analysis?.routed;
    let prelude =
      routed === undefined ? "" : `import { importFrom as ${IMPORT_FROM} } from "cellb:modules"; `;
    // The main module evaluates the registry, so it is there before any code runs.
    if (name === code.mainModule && !prelude) prelude = 'import "cellb:modules"; ';
    modules[name] = prelude ? prefixModule(routed ?? text, prelude) : text;
  }
  return { modules, registry: registrySource(Object.keys(texts), exports, code.mainModule) };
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
): string {
  const q = JSON.stringify;
  return [
    `const names = new Set(${q(names)});`,
    `const resolve = ${RESOLVE_MODULE_NAME_SOURCE};`,
    `const table = { ${names.map((n) => `${q(n)}: () => import(${q(`memory:${n}`)})`).join(", ")} };`,
    // `import("cloudflare:workers")` with a computed specifier, as on workerd: the bundle's own
    // module (its classes, and the loaded code's `env` and `exports`), not the realm's import()
    'const runtime = { "cloudflare:workers": () => import("cloudflare:workers"), "cloudflare:workflows": () => import("cloudflare:workflows") };',
    "export const importFrom = (spec, importer) => {",
    "  const name = resolve(String(spec), importer, names);",
    "  if (name !== undefined) return table[name]();",
    "  return Object.hasOwn(runtime, spec) ? runtime[spec]() : import(spec);",
    "};",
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
  } = {},
): Promise<WorkerModule> {
  // The Worker's listener exceptions: the bundle's global scope (registered below).
  const dispatch = opts.dispatch ?? workerDispatch();
  // nodejs_compat: a process of the bundle's own, the real one but for `nextTick`, which is
  // workerd's (its exceptions the Worker's, statewalker/cellb.dev#594), and `env` with
  // `processEnv`.
  const processKey = opts.nodeCompat ? `p${Math.random().toString(36).slice(2)}` : "";
  if (processKey) {
    const g = globalThis as Record<string, unknown>;
    g.__cellsProcesses ??= {};
    (g.__cellsProcesses as Record<string, unknown>)[processKey] = processView({
      env: opts.processEnv && { ...opts.processEnv },
      nextTick: workerNextTick(() => currentWorkerDispatch() ?? dispatch),
      bindAsyncLocalStorage: !!opts.bindAsyncLocalStorageSnapshot,
    });
  }
  // nodejs_compat_v2's global `setImmediate`, when the bundle has the Node globals.
  const nodeGlobals = !!opts.nodeCompat && !opts.hideNodeGlobals;
  // `env` and `exports` of `cloudflare:workers` belong to one Worker: the bundle reads them
  // from its own scope (empty objects for code that has none).
  const scopeKey = opts.scope ? `s${Math.random().toString(36).slice(2)}` : "";
  if (opts.scope) {
    const g = globalThis as Record<string, unknown>;
    g.__cellsWorkerScopes ??= {};
    (g.__cellsWorkerScopes as Record<string, unknown>)[scopeKey] = opts.scope;
  }
  // The bundle's own `fetch` (loaded code's globalOutbound, else the internet service: public
  // addresses only unless the host opens more) and its WebSocket clients' internet service…
  const outboundKey = `o${Math.random().toString(36).slice(2)}`;
  {
    const g = globalThis as Record<string, unknown>;
    g.__cellsOutbound ??= {};
    // Its RequestInit read by the code's flags, as its Request reads one (`cache` refused without
    // cache_option_enabled).
    (g.__cellsOutbound as Record<string, unknown>)[outboundKey] = workersFetch(
      outbound ?? nodeWorkerFetch(opts.network),
      opts.requestPolicy,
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
  const cfWorkers = ownModule(import.meta.dirname, "cloudflare-workers");
  // This bundle's `cloudflare:workers`: the runtime's classes plus its own `env` and `exports`.
  // A file of its own, kept out of the bundle so it adds no names to the Worker's scope.
  const workersModule = join(outDir, "cloudflare-workers.mjs");
  writeFileSync(
    workersModule,
    [
      `export * from ${JSON.stringify(cfWorkers)};`,
      `const scope = globalThis.__cellsWorkerScopes?.[${JSON.stringify(scopeKey)}];`,
      "export const env = scope ? scope.env : {};",
      "export const exports = scope ? scope.exports : {};",
      "export const waitUntil = (p) => scope?.waitUntil(p);",
    ].join("\n"),
  );
  const memory = "modules" in entry ? entry.modules : undefined;
  await build({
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
      ...(opts.hideNodeGlobals ? HIDDEN_NODE_GLOBALS : {}),
      // nodejs_compat_v2's `setImmediate` and `process` through the global object are the
      // bundle's, as on workerd: their callbacks' exceptions are the Worker's
      // (statewalker/cellb.dev#594).
      ...(nodeGlobals ? globalObjectDefines("__cellbNodeGlobals", NODE_GLOBAL_OBJECT_NAMES) : {}),
    },
    inject: [
      ownModule(import.meta.dirname, "workers-globals"),
      "cellb:global-timers",
      ...(processKey && !opts.hideNodeGlobals ? ["cellb:process-global"] : []),
      ...(nodeGlobals ? ["cellb:node-globals"] : []),
      ...(logs ? ["cellb:console"] : []),
      "cellb:fetch",
    ],
    plugins: [
      {
        name: "cells-modules",
        setup(b) {
          b.onResolve({ filter: /^cellb:console$/ }, () => ({
            path: "console",
            namespace: "cells-console",
          }));
          // nodejs_compat on a Node host: `node:*` are the real Node.js modules, except that
          // `node:fs` also reads workerd's `/bundle` (node-compat/bundle-files.ts), and the
          // callbacks of `node:timers` and of the process's `nextTick` are the Worker's.
          if (opts.nodeCompat) {
            if (processKey) {
              // The bundle's own process: the global, and `node:process` (or "process"),
              // imported or require()d.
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
                    ? `const p = ${own};\nexport { p as process };`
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
            b.onLoad({ filter: /.*/, namespace: "cells-module" }, () => ({
              contents: MODULE_OVERLAY,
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
          // The timers through the global object: the bundle's (workersGlobalDefines).
          b.onResolve({ filter: /^cellb:global-timers$/ }, () => ({
            path: "global-timers",
            namespace: "cells-global-timers",
          }));
          b.onLoad({ filter: /.*/, namespace: "cells-global-timers" }, () => ({
            contents: `import { ${TIMER_GLOBAL_NAMES.join(", ")} } from ${JSON.stringify(ownModule(import.meta.dirname, "workers-globals"))};\n${GLOBAL_TIMERS_SOURCE}`,
            loader: "js",
            resolveDir: import.meta.dirname,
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
            contents: `import { connectWithin } from "cellb:sockets"; import { globalsFlags } from "cellb:globals-flags"; export const connect = connectWithin(globalThis.__cellsNetworks[${JSON.stringify(outboundKey)}], { udpIngress: globalsFlags.udpIngress });`,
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
            contents: memory[a.path],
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
      moduleRulesPlugin(opts.rules),
    ],
  });
  // Its top level runs in no request (as workerd's, at startup), even when the code is loaded
  // during one (a Worker Loader's): what it binds there runs in any (core/io-context.ts).
  return (await inIoContext(undefined, () => import(/* @vite-ignore */ out))) as WorkerModule;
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
  // Its listeners' exceptions, its rejections and its I/O contexts are its own, by its own flags,
  // from its module's evaluation on, though it runs in this realm (statewalker/cellb.dev#600).
  const events = loadedWorkerEvents(own, id);
  const module = (await events.evaluate(() =>
    bundleWorker({ modules, main: code.mainModule, registry }, logs, outbound, {
      dispatch: events.dispatch,
      scope,
      network,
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
    },
): Promise<ProjectRuntime & { config: WranglerConfig }> {
  const { processEnv: processEnvMode, dataDir, ...host } = hostOptions;
  const config = readWranglerConfig(dir);
  checkRunnableConfig(config);
  const nodeCompat = hasNodeCompat(config);
  const nodeAls = hasNodeAls(config);
  const { standardBinaryType, pedanticWpt, reasonByteLimit } = webSocketFlagsOf(config);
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
    ? await bundleWorker({ path: resolve(dir, config.main) }, undefined, undefined, {
        compatibilityFlags,
        cloudflare,
        nodeCompat,
        nodeAls,
        bindAsyncLocalStorageSnapshot: bindsAsyncLocalStorageSnapshot(config),
        standardBinaryType,
        pedanticWpt,
        crossRequestPromises: handlesCrossRequestPromises(config),
        closeReasonByteLimit: reasonByteLimit,
        enhancedErrors: enhancedErrorSerialization(config),
        navigator: navigatorFlagsOf(config),
        globalsFlags: workerGlobalsFlagsOf(config),
        requestPolicy: redirectsOf(config),
        scope,
        dispatch,
        rules: config.rules,
        network: host.network,
        ...(ownEnv ? { processEnv: textVars } : {}),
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
const isolateGlobalsModule = (policy: RedirectPolicy) =>
  `const g = globalThis.__cellsIsolateGlobals; const p = ${JSON.stringify(policy)}; export const Headers = g.Headers, Request = g.requestClassOf(p), Response = g.responseClassOf(p), fetch = g.fetchOf(p), ${ISOLATE_EVENT_GLOBALS.map((n) => `${n} = g.${n}`).join(", ")};`;
const ISOLATE_GLOBAL_DEFINES = Object.fromEntries(
  ISOLATE_GLOBALS.flatMap((n) => [
    [`globalThis.${n}`, n],
    [`self.${n}`, n],
  ]),
);

export function nodeIsolatedLoader(
  storage?: () => CellStorage | undefined,
  /** The project's data directory: facets of loaded code keep their files there (#438). */
  dataDir?: string,
): ModuleLoader {
  return isolatedModuleLoader({
    storage,
    dataDir,
    ready: () => (isolateEntry ??= buildIsolateEntry()),
    spawn: () => {
      const port = new NodeWorker(new URL(`file://${isolateEntryPathSync()}`));
      port.unref(); // an idle isolate never keeps the process alive
      return {
        port: port as unknown as PortLike,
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
        inject: ["cellb:isolate-globals"],
        plugins: [
          {
            name: "isolate-modules",
            setup(b) {
              b.onResolve({ filter: /^cellb:isolate-globals$/ }, () => ({
                path: "globals",
                namespace: "isolate-globals",
              }));
              b.onLoad({ filter: /.*/, namespace: "isolate-globals" }, () => ({
                contents: isolateGlobalsModule(compat.requestPolicy),
                loader: "js",
              }));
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
 * A view of Node's process whose `nextTick` is `nextTick` (workerd's), and whose `env` is `env`
 * when given: everything else reads and writes the real one, so `cwd()`, `versions` and the event
 * emitter behave as they do.
 */
function processView(opts: {
  env?: Record<string, string>;
  nextTick: (callback: unknown, ...args: unknown[]) => void;
  /** The bundle's bind_asynclocalstorage_snapshot_to_request (its `node:async_hooks`). */
  bindAsyncLocalStorage: boolean;
}): NodeJS.Process {
  // `getBuiltinModule("node:async_hooks")` gives the module the bundle imports, as on workerd
  // (its default export): workerd's AsyncLocalStorage, not Node's (statewalker/cellb.dev#596).
  const getBuiltinModule = (id: string) =>
    id === "node:async_hooks" || id === "async_hooks"
      ? workerAsyncHooks(process.getBuiltinModule("node:async_hooks"), opts.bindAsyncLocalStorage)
          .module
      : process.getBuiltinModule(id);
  const own: Record<string | symbol, unknown> = { nextTick: opts.nextTick, getBuiltinModule };
  if (opts.env) own.env = opts.env;
  return new Proxy(process, {
    get: (target, key) => (key in own ? own[key] : Reflect.get(target, key, target)),
    set: (target, key, value) => {
      if (key in own) own[key] = value;
      else Reflect.set(target, key, value, target);
      return true;
    },
    has: (target, key) => key in own || Reflect.has(target, key),
  });
}
