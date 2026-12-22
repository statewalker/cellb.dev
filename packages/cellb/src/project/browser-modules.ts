import {
  globalReadsOf,
  IMPORT_FROM,
  prefixModule,
  resolveModuleName,
  routeDynamicImports,
} from "../bindings/module-registry.js";
import {
  compileWasmModules,
  type LogSink,
  loadedCompat,
  loadedEnhancedErrors,
  type ModuleLoader,
  moduleText,
  outboundFetch,
  type WorkerCode,
} from "../bindings/worker-loader.js";
import { ctxExports } from "../core/handles.js";
import { FUNCTION_IMPORT } from "../isolate/function-imports.js";
import { requestClassOf, workersFetch } from "../ws/workers-fetch.js";
import * as workersModule from "./cloudflare-workers.js";
import { nodeModulesOf, requestPolicyOf } from "./compat-flags.js";
import { rewriteModuleSpecifiers } from "./module-specifiers.js";
import { workerScope } from "./worker-scope.js";

/** Every name of cellb's `cloudflare:workers` (src/project/cloudflare-workers.ts), read from it. */
const WORKERS_CLASSES = `const m = globalThis.__cellsWorkersModule; export const ${Object.keys(
  workersModule,
)
  .filter((n) => n !== "ABORT_ISOLATE")
  .map((n) => `${n} = m.${n}`)
  .join(", ")}; export default m;`;

/**
 * `cloudflare:workers` for a project's own bundle: the classes, and the project's `env` and
 * `exports` from `globalThis.__cellsProjectScope` (set by `browserProjectRuntime`, and by
 * `serveIsolate` for the loaded Worker an isolate runs). The shim is
 * bundled with the Worker, so it declares no names beyond its exports: esbuild would rename the
 * Worker's own variables of the same name, and those names show in error messages. All three are
 * taken when the bundle is evaluated (`waitUntil` holds the scope it found), so several projects
 * can share one realm: the fragment host's shard workers (#191) load each from its own scope.
 */
export const PROJECT_WORKERS_MODULE_SHIM = `${WORKERS_CLASSES} export const env = globalThis.__cellsProjectScope?.env ?? {}, exports = globalThis.__cellsProjectScope?.exports ?? {}, waitUntil = ((s) => (p) => s?.waitUntil(p))(globalThis.__cellsProjectScope);`;

/**
 * The global the `node:*` polyfills of a browser realm are read from (node-compat/browser-registry.ts
 * `nodeRegistryEntries`): set by `browserProjectRuntime` for a project, and by a Worker Loader
 * for code it loads.
 */
export const NODE_MODULES_GLOBAL = "__cellsNodeModules";

const IDENT = /^[A-Za-z_$][\w$]*$/;

/**
 * The source of the `node:*` polyfill `name`, read from `globalThis.__cellsNodeModules`: every key
 * of its registry entry a named export, the entry's `default` (else the entry) the default one.
 */
export function nodeModuleShim(name: string, entry: object): string {
  const names = Object.keys(entry).filter((k) => k !== "default" && IDENT.test(k));
  const m = `globalThis.${NODE_MODULES_GLOBAL}[${JSON.stringify(name)}]`;
  return `const m = ${m}; export default m.default ?? m;${names.length ? ` export const { ${names.join(", ")} } = m;` : ""}`;
}

/**
 * Worker Loader in a browser realm: each module of a WorkerCode becomes a Blob-URL ES
 * module. `cloudflare:workers` resolves to a shim reading the runtime's own classes from
 * `globalThis.__cellsWorkersModule` and the loaded code's own `env` and `exports` (or to
 * `workersModuleShim`, the same for every load); relative imports resolve to the Blob URLs of
 * sibling modules; with a log sink the module gets a module-scoped `console` (Tail Workers).
 */
export function browserModuleLoader(
  workersModuleShim?: string,
  opts: {
    /**
     * This realm is the loaded Worker's own (an isolate): an `import()` in code it builds with
     * `Function` resolves against its modules too (isolate/function-imports.ts).
     */
    functionImports?: boolean;
    /**
     * Globals of the loaded code that are not this realm's (an isolate's workerd event targets,
     * core/dispatch-exceptions.ts): each module that reads one gets it as a binding of its own.
     */
    globals?: object;
  } = {},
): ModuleLoader {
  const blob = (text: string) => URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
  const fixedShimUrl = workersModuleShim && blob(workersModuleShim);
  const globalNames = Object.keys(opts.globals ?? {});
  const globalsKey = `g${Math.random().toString(36).slice(2)}`;
  if (globalNames.length) {
    const g = globalThis as Record<string, unknown>;
    g.__cellsGlobals ??= {};
    (g.__cellsGlobals as Record<string, unknown>)[globalsKey] = opts.globals;
  }
  // The globals module `text` reads (globalReadsOf), as bindings in front of it, on its first
  // line so that its lines keep their numbers.
  const globalsPrelude = (text: string) => {
    const reads = globalNames.length ? globalReadsOf(text, globalNames) : [];
    return reads.length
      ? `const { ${reads.join(", ")} } = globalThis.__cellsGlobals[${JSON.stringify(globalsKey)}]; `
      : "";
  };
  return async (_id: string, loaded: WorkerCode, logs?: LogSink) => {
    const code = await compileWasmModules(loaded);
    const env = code.env ?? {};
    const scope = fixedShimUrl ? undefined : workerScope(env);
    let shimUrl = fixedShimUrl;
    if (scope) {
      const key = `s${Math.random().toString(36).slice(2)}`;
      const g = globalThis as Record<string, unknown>;
      g.__cellsWorkerScopes ??= {};
      (g.__cellsWorkerScopes as Record<string, unknown>)[key] = scope;
      shimUrl = blob(
        `${WORKERS_CLASSES} const s = globalThis.__cellsWorkerScopes[${JSON.stringify(key)}]; export const env = s.env, exports = s.exports, waitUntil = s.waitUntil;`,
      );
    }
    let consolePrelude = "";
    if (logs) {
      const key = `c${Math.random().toString(36).slice(2)}`;
      const g = globalThis as Record<string, unknown>;
      g.__cellsConsoles ??= {};
      const real = globalThis.console;
      const wrap =
        (level: "log" | "info" | "warn" | "error" | "debug") =>
        (...args: unknown[]) => {
          logs(level, args);
          real[level](...args);
        };
      (g.__cellsConsoles as Record<string, unknown>)[key] = Object.assign(Object.create(real), {
        log: wrap("log"),
        info: wrap("info"),
        warn: wrap("warn"),
        error: wrap("error"),
        debug: wrap("debug"),
      });
      consolePrelude = `const console = globalThis.__cellsConsoles[${JSON.stringify(key)}];\n`;
    }
    // Its `Request` and `fetch()` read its own date and flags (requestPolicyOf), as on workerd.
    // Without cache_option_enabled its `Request` is workerd's for them (requestClassOf), which
    // refuses a RequestInit's `cache`; else the realm's.
    const policy = requestPolicyOf(loadedCompat(code));
    const cacheless = policy.cacheOption === false;
    if (cacheless) {
      const key = `r${Math.random().toString(36).slice(2)}`;
      const g = globalThis as Record<string, unknown>;
      g.__cellsRequests ??= {};
      (g.__cellsRequests as Record<string, unknown>)[key] = requestClassOf(policy);
      consolePrelude += `const Request = globalThis.__cellsRequests[${JSON.stringify(key)}];\n`;
    }
    // Its `fetch()`: its globalOutbound's, else the realm's (read at each call), reading its
    // RequestInit by those flags.
    const outbound = outboundFetch(code);
    if (outbound || cacheless) {
      const key = `o${Math.random().toString(36).slice(2)}`;
      const g = globalThis as Record<string, unknown>;
      g.__cellsOutbound ??= {};
      (g.__cellsOutbound as Record<string, unknown>)[key] = workersFetch(
        outbound ?? ((input, init) => globalThis.fetch(input, init)),
        policy,
      );
      consolePrelude += `const fetch = globalThis.__cellsOutbound[${JSON.stringify(key)}];\n`;
    }
    // Its Node.js modules, by its own date and flags as on workerd (statewalker/cellb.dev#595):
    // cellb's polyfills, every one under nodejs_compat (by its bare name too: "path"),
    // node:async_hooks alone under nodejs_als. Any other `node:*` fails when it runs.
    const nodeModules = nodeModulesOf(loadedCompat(code));
    let nodeEntries: Record<string, unknown> = {};
    if (nodeModules !== "none") {
      const all = (await import("../node-compat/browser-registry.js")).nodeRegistryEntries;
      const g = globalThis as Record<string, unknown>;
      g[NODE_MODULES_GLOBAL] ??= all;
      nodeEntries = Object.fromEntries(
        Object.entries(all).filter(
          ([n]) => n.startsWith("node:") && (nodeModules === "all" || n === "node:async_hooks"),
        ),
      );
    }
    const nodeUrls = new Map<string, string>();
    const nodeUrl = (spec: string, importer: string): string | undefined => {
      const name = spec.startsWith("node:") ? spec : `node:${spec}`;
      const entry = Object.hasOwn(nodeEntries, name) ? nodeEntries[name] : undefined;
      if (entry === undefined || entry === null)
        return spec.startsWith("node:") ? missingUrl(spec, importer) : undefined;
      const known = nodeUrls.get(name);
      if (known) return known;
      const url = blob(nodeModuleShim(name, entry as object));
      nodeUrls.set(name, url);
      return url;
    };
    // `import()` the Blob URLs cannot link (a computed specifier, a module's whole name) resolves
    // against this load's modules at run time (module-registry.ts).
    const names = new Set(Object.keys(code.modules));
    const importsKey = `i${Math.random().toString(36).slice(2)}`;
    const g = globalThis as Record<string, unknown>;
    g.__cellsImports ??= {};
    const imports = g.__cellsImports as Record<string, unknown>;
    imports[importsKey] = (spec: unknown, importer: string) => {
      const name = resolveModuleName(String(spec), importer, names);
      // a computed `import("cloudflare:workers")`: the load's own shim, as a literal one links
      if (name === undefined && spec === "cloudflare:workers" && shimUrl)
        return import(/* @vite-ignore */ shimUrl);
      return import(/* @vite-ignore */ name === undefined ? String(spec) : urlOf(name));
    };
    // Code built with `Function` has no module of its own: it resolves from the main module.
    if (opts.functionImports)
      g[FUNCTION_IMPORT] = (spec: unknown) =>
        (imports[importsKey] as (s: unknown, i: string) => Promise<unknown>)(spec, code.mainModule);
    const routed = (name: string) => {
      const text = source(name);
      const out = routeDynamicImports(text, name);
      return out === undefined
        ? text
        : prefixModule(
            out,
            `const ${IMPORT_FROM} = globalThis.__cellsImports[${JSON.stringify(importsKey)}]; `,
          );
    };
    // An import of none of the loaded modules fails when it runs, as on workerd, not when the
    // importing module loads: Kitesurf's page runtime has `import("./__ks_user_classic_regular.js")`
    // and loads that module only for a page with classic scripts.
    const missingUrl = (spec: string, importer: string) =>
      URL.createObjectURL(
        new Blob(
          [
            `throw new Error(${JSON.stringify(`No such module "${spec}" (imported from "${importer}")`)});`,
          ],
          { type: "text/javascript" },
        ),
      );
    const urls = new Map<string, string>();
    // Modules whose Blob URL is being made: a Blob URL exists only once its text (with its
    // imports' URLs) does, so modules that import each other cannot be loaded this way.
    const making: string[] = [];
    const source = (name: string) => {
      const m = code.modules[name];
      if (m === undefined) throw new Error(`Worker Loader: module "${name}" not found`);
      return moduleText(m, name, names);
    };
    const urlOf = (name: string): string => {
      const known = urls.get(name);
      if (known) return known;
      if (making.includes(name))
        throw new Error(
          `Worker Loader: modules import each other (${[...making.slice(making.indexOf(name)), name].join(" → ")}); a browser realm loads each module from a Blob URL, which cannot form a cycle`,
        );
      making.push(name);
      const base = name.includes("/") ? name.slice(0, name.lastIndexOf("/") + 1) : "";
      // Only the module's own imports: the same words in a string, a template or a comment are
      // not imports (a code generator's template may well contain `from "cloudflare:workers"`).
      const text = rewriteModuleSpecifiers(routed(name), (spec) => {
        if (spec === "cloudflare:workers") return shimUrl;
        if (spec.startsWith("./") || spec.startsWith("../")) {
          const target = new URL(spec, `file:///${base}`).pathname.slice(1);
          return names.has(target) ? urlOf(target) : missingUrl(spec, name);
        }
        // a bare import of a module of the map (#501): workerd resolves it against the importer's
        // folder, so at the map's root it is the module's own name. Any other bare import is
        // left to the page (its import map), as before.
        if (!/^[a-z][a-z0-9+.-]*:/i.test(spec) && !spec.startsWith("/")) {
          const target = new URL(spec, `file:///${base}`).pathname.slice(1);
          if (names.has(target)) return urlOf(target);
          return nodeModules === "all" ? nodeUrl(spec, name) : undefined;
        }
        if (spec.startsWith("node:")) return nodeUrl(spec, name);
        return undefined;
      });
      const url = URL.createObjectURL(
        new Blob([consolePrelude + globalsPrelude(text) + text], { type: "text/javascript" }),
      );
      urls.set(name, url);
      making.pop();
      return url;
    };
    const module = (await import(/* @vite-ignore */ urlOf(code.mainModule))) as Record<
      string,
      unknown
    >;
    scope?.bind({
      env,
      exports: ctxExports(module, env, {}, undefined, loadedEnhancedErrors(code)),
    });
    return module;
  };
}
