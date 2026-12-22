import {
  commonJsRequireOf,
  type LogSink,
  loadedCompat,
  type ModuleLoader,
  moduleText,
  outboundFetch,
  type WorkerCode,
} from "../bindings/worker-loader.js";
import { cloudflareGlobal } from "../core/workerd-extensions.js";
import { WorkersHeaders } from "../ws/fetch-text.js";
import { requestClassOf, responseClassOf, workersFetch } from "../ws/workers-fetch.js";
import { nodeCompatGlobals, requestPolicyOf } from "./compat-flags.js";
import { compatibilityFlagsObject, compileCompatibilityFlags } from "./compatibility-flags.js";
import { importValueModule, valueNamespace, workerdDynamicImport } from "./dynamic-import.js";
import { loadedImportMetaShaper } from "./import-meta.js";
import { WORKERS_GLOBAL_NAMES } from "./workers-global-names.js";

/**
 * The runtime side of a project site (`createProjectSite`, in `@statewalker/cellb/site`): the
 * registry its `~deps` proxies read, and the Worker Loader that uploads code to it. Nothing here
 * compiles code, so the browser host and the isolates import this module without pulling in
 * webrun-modules (and lightningcss-wasm) — only projects that build a site do.
 */
export const LOADED_CONSOLES = "__cellsLoadedConsoles";

/**
 * What `cloudflare:workers` exports on a site (`env` and `exports` are a project's own): every
 * name of src/project/cloudflare-workers.ts but ABORT_ISOLATE (test/p274-site-workers-module-names
 * keeps them in step). A namespace import sees only these names.
 */
export const WORKERS_MODULE_NAMES = [
  "DurableObject",
  "WorkerEntrypoint",
  "WorkflowEntrypoint",
  "RpcTarget",
  "abortIsolate",
  "restore",
  "RpcPromise",
  "RpcProperty",
  "RpcStub",
  "ServiceStub",
  "Span",
  "tracing",
  "env",
  "exports",
  "waitUntil",
];

/** The Workers globals of core/dispatch-exceptions.ts, the realm's own where a host has none. */
const EVENT_GLOBAL_NAMES = new Set<string>([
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
]);

/**
 * The registry the `~deps` proxies read, for the realm that runs the Worker code. The project
 * and the Workers it loads share this realm's registry, but not their proxies: each has its own
 * module server, so a proxy of loaded code is a module under `<site>loaded/`. A proxy reads the
 * registry while it is evaluated, so the caller on the stack tells whose it is: loaded code gets
 * `workersModule` (`env` and `exports` empty), the project `projectWorkersModule` (its own).
 */
export function workersHostRegistry(entries: {
  /** nodejs_compat: "node:buffer" → module namespace, and the Buffer/process globals. */
  node?: Record<string, unknown>;
  workersModule: object;
  /** With `loadedPrefix` (`<site>loaded/`): the project's own `cloudflare:workers`. */
  projectWorkersModule?: object;
  /**
   * With `loadedPrefix`: the project's own `node:module` (its `createRequire()` workerd's for the
   * project, statewalker/cellb.dev#558); loaded code keeps `node`'s.
   */
  projectNodeModule?: object;
  loadedPrefix?: string;
  emailModule?: unknown;
  socketsModule?: unknown;
  workflowsModule?: unknown;
  Headers?: unknown;
  Request: unknown;
  Response: unknown;
  WebSocketPair: unknown;
  caches: unknown;
  Cache?: unknown;
  CacheStorage?: unknown;
  HTMLRewriter: unknown;
  WebSocketRequestResponsePair?: unknown;
  WebSocket?: unknown;
  CloseEvent?: unknown;
  /** Worker code's global `fetch` (the internet service, core/network.ts). */
  fetch?: unknown;
  /** workerd's event targets and global scope functions (core/dispatch-exceptions.ts). */
  EventTarget?: unknown;
  AbortController?: unknown;
  AbortSignal?: unknown;
  MessageChannel?: unknown;
  ErrorEvent?: unknown;
  addEventListener?: unknown;
  removeEventListener?: unknown;
  dispatchEvent?: unknown;
  reportError?: unknown;
  queueMicrotask?: unknown;
  /** The project's `Cloudflare` (its compatibility flags, core/workerd-extensions.ts). */
  Cloudflare?: unknown;
  /** Worker code's `structuredClone` (its errors in the project's mode); else the realm's. */
  structuredClone?: unknown;
  /** Worker code's `DOMException` (workers-globals-module.ts's); else the realm's. */
  DOMException?: unknown;
  /** Worker code's `URLPattern` (workers-globals-module.ts's: the realm's, else a polyfill). */
  URLPattern?: unknown;
}): void {
  const map = new Map<string, unknown>([
    ["cloudflare:workers", { env: {}, exports: {}, waitUntil: () => {}, ...entries.workersModule }],
    ["cloudflare:email", entries.emailModule],
    ["cloudflare:sockets", entries.socketsModule],
    ["cloudflare:workflows", entries.workflowsModule],
    // The event globals a host leaves out are the realm's own (a loaded Worker's realm).
    ...WORKERS_GLOBAL_NAMES.map(
      (n) =>
        [
          n,
          entries[n] ??
            (EVENT_GLOBAL_NAMES.has(n) ? (globalThis as Record<string, unknown>)[n] : undefined),
        ] as const,
    ),
    ["structuredClone", entries.structuredClone ?? globalThis.structuredClone],
    ["DOMException", entries.DOMException ?? globalThis.DOMException],
    ...Object.entries(entries.node ?? {}),
  ]);
  const { loadedPrefix } = entries;
  // The project's own modules, where loaded code (told by the calling module) has others.
  const projects = new Map<string, object | undefined>([
    ["cloudflare:workers", entries.projectWorkersModule],
    ["node:module", entries.projectNodeModule],
  ]);
  (globalThis as Record<string, unknown>).__webrunHostRegistry = {
    get: (k: string) => {
      const project = projects.get(k);
      return project && loadedPrefix && !(new Error().stack ?? "").includes(loadedPrefix)
        ? project
        : map.get(k);
    },
    has: (k: string) => map.has(k),
    set: (k: string, v: unknown) => void map.set(k, v),
  };
}

export const ESM_HEADER = "x-cellb-esm";

/**
 * The globals of its own a loaded Worker's modules read on a site, by the Worker's id (site.ts's
 * module server of that Worker): `globalThis[LOADED_SITE_GLOBALS][id]`, which its loader sets
 * before it imports the code (`ownSiteGlobals`). A name it does not hold is read as before.
 */
export const LOADED_SITE_GLOBALS = "__cellsLoadedSiteGlobals";

/** The names `ownSiteGlobals` gives a loaded Worker's modules on a site. */
export const LOADED_SITE_GLOBAL_NAMES = [
  "Headers",
  "Request",
  "Response",
  "fetch",
  "process",
  "Buffer",
  "global",
] as const;

/**
 * Sets the globals a loaded Worker's modules on a site read, by its own date and flags, as for
 * code sent as modules (browser-modules.ts) and on Node (statewalker/cellb.dev#554): `process`,
 * `Buffer` and `global` under its own nodejs_compat_v2, else none, whatever the project's flags;
 * its `Headers`, `Request`, `Response` and `fetch()` workerd's by its own flags (`cache` refused
 * without cache_option_enabled, header values and status texts of any text, `encodeBody`). Its
 * `fetch()` goes through `base`.
 */
export async function ownSiteGlobals(
  id: string,
  code: Pick<WorkerCode, "compatibilityDate" | "compatibilityFlags">,
  base: typeof fetch,
): Promise<void> {
  const compat = loadedCompat(code as WorkerCode);
  const policy = requestPolicyOf(compat);
  const node = nodeCompatGlobals(compat)
    ? (await import("../node-compat/install.js")).nodeGlobalValues()
    : undefined;
  const own: Record<(typeof LOADED_SITE_GLOBAL_NAMES)[number], unknown> = {
    Headers: WorkersHeaders,
    Request: requestClassOf(policy),
    Response: responseClassOf(policy),
    fetch: workersFetch(base, policy),
    process: node?.process,
    Buffer: node?.Buffer,
    global: node ? globalThis : undefined,
  };
  const g = globalThis as Record<string, unknown>;
  g[LOADED_SITE_GLOBALS] ??= {};
  (g[LOADED_SITE_GLOBALS] as Record<string, unknown>)[id] = own;
}

/**
 * Stores one module of loaded code on the site (PUT /loaded-src/<id>/<name>). Source goes
 * through webrun-modules; a text, json or wasm entry is stored as the ESM that wraps it.
 */
export function putLoadedModule(
  url: string,
  m: WorkerCode["modules"][string],
  code?: WorkerCode,
): Promise<Response> {
  const wrapped = typeof m === "object" && !("js" in m) && !("esModule" in m);
  // The module's name in the code: the URL's path after the code's directory.
  const name = code
    ? (Object.keys(code.modules).find((n) => code.modules[n] === m && url.endsWith(`/${n}`)) ??
      url.slice(url.lastIndexOf("/") + 1))
    : url.slice(url.lastIndexOf("/") + 1);
  return fetch(url, {
    method: "PUT",
    body: code
      ? moduleText(m, name, new Set(Object.keys(code.modules)), commonJsRequireOf(code))
      : moduleText(m, name),
    headers: wrapped ? { [ESM_HEADER]: "1" } : {},
  });
}

/**
 * What the site's modules of loaded code `id` read as their own (site.ts maps them to these): its
 * `Cloudflare` and each module's `import.meta`, by the code's own date and flags, as workerd gives
 * each loaded Worker (statewalker/cellb.dev#559).
 */
export function installLoadedSiteGlobals(
  id: string,
  code: Pick<WorkerCode, "compatibilityDate" | "compatibilityFlags" | "mainModule">,
  modules: { names: readonly string[]; base: string },
): void {
  const flags = compileCompatibilityFlags(code.compatibilityDate, code.compatibilityFlags);
  const g = globalThis as unknown as Record<string, Record<string, unknown> | undefined>;
  g.__cellsLoadedCloudflares ??= {};
  g.__cellsLoadedCloudflares[id] = cloudflareGlobal(compatibilityFlagsObject(flags), {
    toStringTag: flags.has("set_tostring_tag"),
  });
  g.__cellsLoadedImportMetas ??= {};
  g.__cellsLoadedImportMetas[id] = loadedImportMetaShaper(flags, code.mainModule);
  // Its `import()` left to run time (site.ts's loaded transform): its own modules, by name from
  // the importer's, the built-ins as its static imports get them, or workerd's error
  // (statewalker/cellb.dev#557).
  g.__cellsLoadedImports ??= {};
  g.__cellsLoadedImports[id] = workerdDynamicImport(flags, {
    modules: modules.names,
    load: (name) => import(/* @vite-ignore */ `${modules.base}${name}`),
    builtin: siteBuiltinModule,
  });
}

/**
 * A built-in module for an `import()` left to run time in a site's modules, as their static
 * imports see it: the site's registry's entry. The registry tells loaded code from the project's
 * by the calling module (workersHostRegistry), so it is read at once, during the call.
 */
export function siteBuiltinModule(spec: string): Promise<unknown> {
  try {
    return importValueModule(siteRegistryValue(spec));
  } catch (err) {
    return Promise.reject(err);
  }
}

/** The site's registry's entry for a built-in module (a function too: `node:assert`'s). */
function siteRegistryValue(spec: string): object {
  const value = (
    globalThis as unknown as { __webrunHostRegistry?: { get(k: string): unknown } }
  ).__webrunHostRegistry?.get(spec);
  if (value === null || (typeof value !== "object" && typeof value !== "function"))
    throw new Error(`${spec} is not available in browsers`);
  return value;
}

/**
 * A built-in module for a `require()` of a site's modules (workerd-require.ts), as their static
 * imports see it: a `node:` one's namespace has the registry's entry as its default (webrun-modules'
 * proxies, valueNamespace), a `cloudflare:` one is the entry, which has no default (workerd's).
 */
export function siteRequireBuiltin(spec: string): object {
  const value = siteRegistryValue(spec);
  return spec.startsWith("node:") ? valueNamespace(value) : value;
}

/**
 * Worker Loader over the site: `LOADER.get(id, () => code)` uploads the modules to
 * `/loaded-src/<id>/…` and imports `/loaded/<id>/~/<main>` — compiled by webrun-modules and
 * fetched by the browser like any other module. Works in pages, workers and ServiceWorkers.
 */
export function siteModuleLoader(baseUrl: string): ModuleLoader {
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return async (id: string, code: WorkerCode, logs?: LogSink) => {
    const dir = encodeURIComponent(id);
    for (const [name, m] of Object.entries(code.modules)) {
      const res = await putLoadedModule(`${base}loaded-src/${dir}/${name}`, m, code);
      if (!res.ok) throw new Error(`Worker Loader: cannot store ${id}/${name}: ${res.status}`);
    }
    installLoadedSiteGlobals(id, code, {
      names: Object.keys(code.modules),
      base: `${base}loaded/${dir}/~/`,
    });
    // Its globals are its own, though this realm is the project's: its outbound's `fetch()`
    // (else this realm's, read at each call), its own date and flags.
    const outbound = outboundFetch(code);
    await ownSiteGlobals(id, code, outbound ?? ((input, init) => globalThis.fetch(input, init)));
    if (logs) {
      const g = globalThis as Record<string, unknown>;
      g[LOADED_CONSOLES] ??= {};
      const real = globalThis.console;
      const wrap =
        (level: "log" | "info" | "warn" | "error" | "debug") =>
        (...args: unknown[]) => {
          logs(level, args);
          real[level](...args);
        };
      (g[LOADED_CONSOLES] as Record<string, unknown>)[id] = Object.assign(Object.create(real), {
        log: wrap("log"),
        info: wrap("info"),
        warn: wrap("warn"),
        error: wrap("error"),
        debug: wrap("debug"),
      });
    }
    return (await import(/* @vite-ignore */ `${base}loaded/${dir}/~/${code.mainModule}`)) as Record<
      string,
      unknown
    >;
  };
}
