import { type FilesApi, readText } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import {
  defaultGlobals,
  newDefaultTransform,
  newModuleServer,
  type Transform,
} from "@statewalker/webrun-modules";
import { SiteBuilder, type SiteHandler } from "@statewalker/webrun-site-builder";
import { routeComputedImports } from "../bindings/module-registry.js";
import { nativeAsyncContext } from "../core/async-context.js";
import { NODE_POLYFILL_FILES, NODE_POLYFILL_PACKAGES } from "../node-compat/modules.js";
import { BUNDLE_GLOBALS } from "./bundle-builtins.js";
import { BUNDLE_IMPORT, BUNDLE_IMPORT_PRELUDE } from "./dynamic-import.js";
import { IMPORT_META_PRELUDE } from "./import-meta.js";
import { lowerAwait } from "./lower-await.js";
import { TIMER_GLOBALS } from "./scheduler.js";
import {
  ESM_HEADER,
  LOADED_CONSOLES,
  LOADED_SITE_GLOBAL_NAMES,
  LOADED_SITE_GLOBALS,
  WORKERS_MODULE_NAMES,
} from "./site-loader.js";
import { WORKERS_GLOBAL_NAMES, WRITABLE_GLOBAL_EXPRESSIONS } from "./workers-global-names.js";

/** webrun-modules' transform, then `lowerAwait` on its output. */
function loweringTransform(): Transform {
  const base = newDefaultTransform(true);
  return {
    async transform(file, rewrite) {
      const r = await base.transform(file, rewrite);
      return { ...r, code: lowerAwait(r.code) };
    },
  };
}

const USES_IMPORT_META = /\bimport\s*\.\s*meta\b/;

/** `code` with `prelude` on the line the module starts on (after a `#!` line). */
function prefixed(code: string, prelude: string): string {
  if (!code.startsWith("#!")) return `${prelude}${code}`;
  const at = code.indexOf("\n") + 1;
  return at === 0 ? `${code}\n${prelude}` : `${code.slice(0, at)}${prelude}${code.slice(at)}`;
}

/**
 * `base`, then the project's modules start by making their `import.meta` workerd's, if they read
 * it (import-meta.ts: as the modules of a bundle, each sees the one module `workerd serve` makes
 * of the project), and send the `import()` calls left to run time (a computed specifier) to the
 * realm's `__cellsGlobals.importFrom` (dynamic-import.ts: as that one module's, statewalker/cellb.dev#557).
 * The `main` module publishes its namespace while it is evaluated (it imports itself), for a
 * `require()` of workerd serve's one module (bundle-builtins.ts, statewalker/cellb.dev#558).
 */
function projectModuleTransform(base: Transform, main?: string): Transform {
  const mainPath = main?.replace(/^(\.\/|\/)+/, "");
  return {
    async transform(file, rewrite) {
      const r = await base.transform(file, rewrite);
      if (file.format === "cjs") return r;
      const routed = routeComputedImports(r.code, BUNDLE_IMPORT);
      let code = routed ?? r.code;
      let prelude =
        (USES_IMPORT_META.test(r.code) ? IMPORT_META_PRELUDE : "") +
        (routed === undefined ? "" : BUNDLE_IMPORT_PRELUDE);
      if (mainPath !== undefined && file.path.replace(/^\/+/, "") === mainPath) {
        const self = `./${mainPath.slice(mainPath.lastIndexOf("/") + 1)}`;
        prelude += `import * as __cellbOwn from ${JSON.stringify(self)}; const __cellbMain = (${BUNDLE_GLOBALS}.mainModule = { namespace: __cellbOwn, evaluating: true });`;
        code = `${code}\n__cellbMain.evaluating = false;\n`;
      }
      return prelude ? { ...r, code: prefixed(code, prelude) } : r;
    },
  };
}

/**
 * `base`, then the modules of loaded code `id` start by making their `import.meta` their own, if
 * they read it (installLoadedSiteGlobals: `file:///bundle/<module>`, as workerd names a loaded
 * Worker's modules), and send the `import()` calls left to run time to the loaded code's own
 * resolution (installLoadedSiteGlobals, statewalker/cellb.dev#557).
 */
function loadedModuleTransform(id: string, base: Transform): Transform {
  return {
    async transform(file, rewrite) {
      const r = await base.transform(file, rewrite);
      if (file.format === "cjs") return r;
      const name = file.path.replace(/^\/+/, "");
      const routed = routeComputedImports(r.code, BUNDLE_IMPORT);
      const q = JSON.stringify;
      const prelude =
        (USES_IMPORT_META.test(r.code)
          ? `globalThis.__cellsLoadedImportMetas?.[${q(id)}]?.(import.meta, ${q(name)});`
          : "") +
        (routed === undefined
          ? ""
          : `const ${BUNDLE_IMPORT} = (s) => globalThis.__cellsLoadedImports[${q(id)}](s, ${q(name)});`);
      return prelude ? { ...r, code: prefixed(routed ?? r.code, prelude) } : r;
    },
  };
}

/**
 * A project served by an in-browser "HTTP server" (webrun-site-builder handler, hosted in a
 * ServiceWorker by webrun-site-host): the browser's own module loader then fetches the
 * Worker code from real URLs — no bundling, no Blob URLs.
 *
 *   GET  /modules/~/<path>        the project's sources compiled to ESM by webrun-modules
 *   PUT  /loaded-src/<id>/<file>  a Worker Loader stores the modules of loaded code
 *   GET  /loaded/<id>/~/<file>    loaded code compiled to ESM by webrun-modules
 *   GET  /src/<path>              raw project files
 *
 * `cloudflare:workers` and the Workers globals (`Response` with status 101, `WebSocketPair`)
 * are webrun-modules `~deps` proxies that read `globalThis.__webrunHostRegistry` in the realm
 * that imports the code (see `workersHostRegistry`). Each loaded Worker gets its own module
 * server whose `console` proxy selects that Worker's console (Tail Workers).
 */
export function createProjectSite(opts: {
  projectFiles: FilesApi;
  /**
   * nodejs_compat: serves the `node:*` modules, and (see `lowerAwait`) lowers the modules' awaits
   * to generators so that AsyncLocalStorage stores follow them. It must match the project's
   * flags as the browser host reads them (nodejs_compat or nodejs_compat_v2 for its compatibility
   * date and flags, or nodejs_als): without AsyncContext, the browser host makes continuations
   * carry stores for such a project, which awaits that are not lowered would not see.
   */
  nodeCompat?: boolean;
  /**
   * Lower `await` in the modules served. Default: with `nodeCompat`, unless this browser has
   * AsyncContext (the engine then carries the stores through native awaits, as workerd does).
   */
  lowerAwait?: boolean;
  /**
   * The `node:*` registry entries of the realm that runs the code (`nodeRegistryEntries`): a
   * namespace import (`import * as assert from "node:assert"`) exports the keys the server
   * sees here, so without them its members are undefined.
   */
  nodeModules?: Record<string, unknown>;
  /**
   * The project's main module (wrangler `main`), whose namespace a `require()` of node:module's
   * createRequire() finds while it is evaluated (statewalker/cellb.dev#558).
   */
  main?: string;
}): SiteHandler {
  const host = "globalThis.__webrunHostRegistry.get";
  // nodejs_compat: node:* and the Buffer/process globals come from the realm's registry too.
  // A namespace import (`import * as cf`) exports the keys the server sees here.
  const provided: Record<string, object> = {
    "cloudflare:workers": Object.fromEntries(WORKERS_MODULE_NAMES.map((n) => [n, null])),
    "cloudflare:email": { EmailMessage: null },
    "cloudflare:sockets": { connect: null },
    "cloudflare:workflows": { NonRetryableError: null },
  };
  if (opts.nodeCompat)
    for (const name of [
      ...Object.keys(NODE_POLYFILL_PACKAGES),
      ...Object.keys(NODE_POLYFILL_FILES),
    ])
      provided[name] = (opts.nodeModules?.[name] as object) ?? {};
  const globals = {
    ...Object.fromEntries(WORKERS_GLOBAL_NAMES.map((n) => [n, `${host}(${JSON.stringify(n)})`])),
    // The host's gated timers (the browser host's `__cellsGlobals`).
    ...TIMER_GLOBALS,
    // workerd's navigator for the project's flags (the browser host's `__cellsGlobals`). Only the
    // bare names: `globalThis.navigator` stays the realm's on a site.
    ...WRITABLE_GLOBAL_EXPRESSIONS,
    ...(opts.nodeCompat ? { Buffer: `${host}("Buffer")`, process: `${host}("process")` } : {}),
  };
  // nodejs_compat without AsyncContext: awaits lowered to generators, so that AsyncLocalStorage
  // stores follow them (the browser host installs the polyfill's continuations for such a project).
  const lower = opts.lowerAwait ?? (!!opts.nodeCompat && !nativeAsyncContext());
  const transform = lower ? loweringTransform() : undefined;
  const modules = newModuleServer({
    cache: new MemFilesApi(),
    project: opts.projectFiles,
    basePath: "/modules/",
    target: "browser",
    provided,
    globals,
    transform: projectModuleTransform(transform ?? newDefaultTransform(true), opts.main),
  });
  // One module server per loaded Worker: its globals proxy (one per project root in
  // webrun-modules) can then bind `console` to that Worker's own console (Tail Workers), and the
  // globals of its own date and flags to its own (site-loader.ts's `ownSiteGlobals`: its
  // `process` is none without its nodejs_compat_v2, whatever the project's).
  // `esm`: modules stored as ESM already (text, json, wasm entries), served as they are: the
  // module server would serve `math.wasm` or `text.txt` by their extension.
  const before: Record<string, string> = { ...defaultGlobals("browser"), ...globals };
  const ownGlobals = (id: string) =>
    Object.fromEntries(
      LOADED_SITE_GLOBAL_NAMES.map((n) => [
        n,
        `((own) => (own && ${JSON.stringify(n)} in own ? own.${n} : ${before[n]}))(globalThis.${LOADED_SITE_GLOBALS}?.[${JSON.stringify(id)}])`,
      ]),
    );
  const loaded = new Map<
    string,
    { files: FilesApi; server: ReturnType<typeof newModuleServer>; esm: Set<string> }
  >();
  const loadedFor = (id: string) => {
    let l = loaded.get(id);
    if (!l) {
      const files = new MemFilesApi();
      const server = newModuleServer({
        cache: new MemFilesApi(),
        project: files,
        basePath: `/loaded/${encodeURIComponent(id)}/`,
        target: "browser",
        provided,
        transform: loadedModuleTransform(id, transform ?? newDefaultTransform(true)),
        globals: {
          ...globals,
          console: `(globalThis.${LOADED_CONSOLES}?.[${JSON.stringify(id)}] ?? globalThis.console)`,
          ...ownGlobals(id),
          // The loaded Worker's own (installLoadedSiteGlobals), not its loader's.
          Cloudflare: `(globalThis.__cellsLoadedCloudflares?.[${JSON.stringify(id)}] ?? ${host}("Cloudflare"))`,
        },
      });
      l = { files, server, esm: new Set() };
      loaded.set(id, l);
    }
    return l;
  };
  return new SiteBuilder()
    .setEndpoint("/modules/*", (req) => modules.fetch(req))
    .setEndpoint("/loaded/:id/*", async (req, env) => {
      const l = loadedFor(decodeURIComponent(String(env.params.id)));
      const path = decodeURIComponent(
        new URL(req.url).pathname.slice(`/loaded/${env.params.id}/~`.length),
      );
      if (!l.esm.has(path)) return l.server.fetch(req);
      return new Response(await readText(l.files, path), {
        headers: { "content-type": "text/javascript" },
      });
    })
    .setEndpoint("/loaded-src/:id/*", "PUT", async (req, env) => {
      const id = decodeURIComponent(String(env.params.id));
      const path = decodeURIComponent(
        new URL(req.url).pathname.slice(`/loaded-src/${env.params.id}`.length),
      );
      const l = loadedFor(id);
      await l.files.write(path, [new Uint8Array(await req.arrayBuffer())]);
      if (req.headers.has(ESM_HEADER)) l.esm.add(path);
      return new Response(null, { status: 204 });
    })
    .setFiles("/src", opts.projectFiles)
    .build();
}
