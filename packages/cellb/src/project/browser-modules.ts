import {
  globalReadsOf,
  IMPORT_FROM,
  prefixModule,
  routeDynamicImports,
  USES_IMPORT_META,
} from "../bindings/module-registry.js";
import {
  commonJsRequireOf,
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
import { cloudflareGlobal } from "../core/workerd-extensions.js";
import { FUNCTION_IMPORT } from "../isolate/function-imports.js";
import { WorkersHeaders } from "../ws/fetch-text.js";
import { requestClassOf, responseClassOf, workersFetch } from "../ws/workers-fetch.js";
import * as workersModule from "./cloudflare-workers.js";
import { nodeModulesOf, requestPolicyOf } from "./compat-flags.js";
import { compatibilityFlagsObject, compileCompatibilityFlags } from "./compatibility-flags.js";
import { workerdDynamicImport } from "./dynamic-import.js";
import { loadedImportMetaShaper } from "./import-meta.js";
import { rewriteModuleSpecifiers } from "./module-specifiers.js";
import { workerScope } from "./worker-scope.js";

/**
 * Every name of cellb's `cloudflare:workers` (src/project/cloudflare-workers.ts), read from it.
 * No default export: workerd's module has none (a `require()` of it gives its namespace,
 * statewalker/cellb.dev#558).
 */
const WORKERS_CLASSES = `const m = globalThis.__cellsWorkersModule; export const ${Object.keys(
  workersModule,
)
  .filter((n) => n !== "ABORT_ISOLATE")
  .map((n) => `${n} = m.${n}`)
  .join(", ")};`;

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
 * sibling modules; each module gets module-scoped Workers globals of the code's own date and
 * flags, and with a log sink a `console` of its own (Tail Workers).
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
     * This realm is the loaded Worker's own (an isolate): its `globalThis.Cloudflare` becomes the
     * loaded code's, as workerd gives each Worker its own; else each module reads its own as a
     * binding of its module scope.
     */
    ownRealm?: boolean;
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
    // The globals of its own each module reads (`preludeOf`), as `name → global`.
    const own: Record<string, unknown> = {};
    if (logs) {
      const real = globalThis.console;
      const wrap =
        (level: "log" | "info" | "warn" | "error" | "debug") =>
        (...args: unknown[]) => {
          logs(level, args);
          real[level](...args);
        };
      own.console = Object.assign(Object.create(real), {
        log: wrap("log"),
        info: wrap("info"),
        warn: wrap("warn"),
        error: wrap("error"),
        debug: wrap("debug"),
      });
    }
    // Its `Headers`, `Request`, `Response` and `fetch()` are workerd's, read by its own date and
    // flags (requestPolicyOf), as in a Node isolate (isolate/node-entry.ts): `cache` refused
    // without cache_option_enabled, header values and status texts of any text, `encodeBody`
    // (statewalker/cellb.dev#590). Its `fetch()`: its globalOutbound's, else the realm's (read at
    // each call).
    const policy = requestPolicyOf(loadedCompat(code));
    const outbound = outboundFetch(code);
    Object.assign(own, {
      Headers: WorkersHeaders,
      Request: requestClassOf(policy),
      Response: responseClassOf(policy),
      fetch: workersFetch(outbound ?? ((input, init) => globalThis.fetch(input, init)), policy),
    });
    const ownKey = `g${Math.random().toString(36).slice(2)}`;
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
    const g = globalThis as Record<string, unknown>;
    g.__cellsLoadedGlobals ??= {};
    (g.__cellsLoadedGlobals as Record<string, unknown>)[ownKey] = own;
    // A module that declares one of these names itself keeps its own, as a module's declaration
    // shadows the global on workerd (a second declaration would be a SyntaxError).
    const preludeOf = (text: string) => {
      const names = Object.keys(own).filter((n) => !mayDeclare(text, n));
      return names.length
        ? `const { ${names.join(", ")} } = globalThis.__cellsLoadedGlobals[${JSON.stringify(ownKey)}];\n`
        : "";
    };
    const flags = compileCompatibilityFlags(code.compatibilityDate, code.compatibilityFlags);
    // `import()` the Blob URLs cannot link (a computed specifier, a module's whole name) as workerd
    // resolves it, by the code's own flags (dynamic-import.ts, statewalker/cellb.dev#557): this
    // load's modules by name from the importer's, a built-in as a static import of it links (a
    // computed `import("cloudflare:workers")` the load's own shim), else workerd's error.
    const names = new Set(Object.keys(code.modules));
    const require = commonJsRequireOf(code);
    const importsKey = `i${Math.random().toString(36).slice(2)}`;
    g.__cellsImports ??= {};
    const imports = g.__cellsImports as Record<string, unknown>;
    const importFrom = workerdDynamicImport(flags, {
      modules: names,
      load: (name) => import(/* @vite-ignore */ urlOf(name)),
      builtin: (spec) =>
        import(
          /* @vite-ignore */ spec === "cloudflare:workers" && shimUrl
            ? shimUrl
            : // a `node:*` one of its own flags: the polyfill a static import links (#595)
              (spec.startsWith("node:") && nodeUrl(spec, code.mainModule)) || spec
        ),
    });
    imports[importsKey] = importFrom;
    // Code built with `Function` has no module of its own: it resolves from the main module.
    if (opts.functionImports)
      g[FUNCTION_IMPORT] = (spec: unknown) => importFrom(spec, code.mainModule);
    // Each module's `import.meta` its own, as on workerd: made so when the module starts.
    // Its `Cloudflare`, by its own flags (statewalker/cellb.dev#559).
    const cloudflare = cloudflareGlobal(compatibilityFlagsObject(flags), {
      toStringTag: flags.has("set_tostring_tag"),
    });
    if (opts.ownRealm) g.Cloudflare = cloudflare;
    else own.Cloudflare = cloudflare;
    g.__cellsLoadedImportMetas ??= {};
    (g.__cellsLoadedImportMetas as Record<string, unknown>)[importsKey] = loadedImportMetaShaper(
      flags,
      code.mainModule,
    );
    const routed = (name: string) => {
      const text = source(name);
      const out = routeDynamicImports(text, name);
      const meta = USES_IMPORT_META.test(text)
        ? `globalThis.__cellsLoadedImportMetas[${JSON.stringify(importsKey)}](import.meta, ${JSON.stringify(name)}); `
        : "";
      return out === undefined
        ? meta
          ? prefixModule(text, meta)
          : text
        : prefixModule(
            out,
            `const ${IMPORT_FROM} = globalThis.__cellsImports[${JSON.stringify(importsKey)}]; ${meta}`,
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
      return moduleText(m, name, names, require);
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
        new Blob([preludeOf(text) + globalsPrelude(text) + text], { type: "text/javascript" }),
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

/**
 * Whether a module's text may declare `name` at its top level: after `var`, `let`, `const`,
 * `class` or `function`, in a destructuring after `var`, `let` or `const`, in an import clause, or
 * as a later declarator (`, name =`). Words in strings, comments and nested scopes count too: a
 * doubt is a declaration, which leaves the name to the module (it then reads the realm's global).
 */
export function mayDeclare(text: string, name: string): boolean {
  if (!text.includes(name)) return false;
  const word = `(?<![\\w$.])${name}(?![\\w$])`;
  return [
    `\\b(?:var|let|const|class|function)\\b[\\s*]*${name}(?![\\w$])`,
    `\\b(?:var|let|const)\\s*[[{][^;]*${word}`,
    `\\bimport\\b[^;"'\`(]*${word}`,
    `,\\s*${name}\\s*[=;]`,
  ].some((source) => new RegExp(source).test(text));
}
