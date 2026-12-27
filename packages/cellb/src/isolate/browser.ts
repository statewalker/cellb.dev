import {
  compileWasmModules,
  type ModuleLoader,
  type WorkerCode,
} from "../bindings/worker-loader.js";
import type { CellStorage } from "../ports.js";
import { putLoadedModule } from "../project/site-loader.js";
import { isolatedModuleLoader } from "./host.js";
import type { PortLike } from "./protocol.js";

/**
 * Isolated loading in browsers: each loaded Worker runs in its own Dedicated Worker
 * (`isolateScript`, e.g. src/isolate/isolate-worker.ts). With `siteBaseUrl` (the in-browser
 * HTTP server, docs/browser-host.md) its modules are uploaded and imported from URLs; otherwise they
 * travel to the isolate and become Blob-URL modules there.
 */
export function browserIsolatedLoader(opts: {
  /** The isolate's script, or a function that starts a Dedicated Worker running it. */
  isolateScript: URL | (() => Worker);
  siteBaseUrl?: string;
  /**
   * Prefix of the OPFS SQLite pools the facets of loaded code are kept in: one pool per facet of
   * the host's objects, whatever loaded Worker runs it (statewalker/cellb.dev#646). A pool per
   * loaded id, as CellB kept them before, is read once: its facets are copied to their own.
   */
  storagePrefix?: string;
  /** A former prefix of the pools per loaded id: read where none has the current prefix. */
  legacyStoragePrefix?: string;
  /** The host's storage: facets of loaded code are logged and restored through it. */
  storage?: () => CellStorage | undefined;
}): ModuleLoader {
  const storagePrefix = opts.storagePrefix ?? "isolate";
  const storageName = (id: string) => `${storagePrefix}-${id}`.replace(/[^\w.-]/g, "_");
  const legacyStorageName = (id: string) =>
    opts.legacyStoragePrefix
      ? `${opts.legacyStoragePrefix}-${id}`.replace(/[^\w.-]/g, "_")
      : undefined;
  return isolatedModuleLoader({
    storage: opts.storage,
    // The isolates keep the facets in OPFS pools of their own (isolate-worker.ts).
    ownFacetFiles: true,
    spawn: () => {
      const script = opts.isolateScript;
      const w = typeof script === "function" ? script() : new Worker(script, { type: "module" });
      // Its realm reports the loaded code's own exceptions itself (isolate-worker.ts): an error
      // here is a Worker that could not start, or that the browser ended. It answers nothing.
      const ended = new Promise<Error>((resolve) => {
        w.addEventListener(
          "error",
          (e) => {
            e.preventDefault(); // its calls report it; not this realm's own uncaught error
            w.terminate();
            resolve(new Error(e.message || "its Dedicated Worker failed"));
          },
          { once: true },
        );
      });
      return { port: w as unknown as PortLike, terminate: () => w.terminate(), ended };
    },
    prepare: async (id: string, code: WorkerCode) => {
      if (!opts.siteBaseUrl)
        return {
          // Compiled here once: a Dedicated Worker takes a WebAssembly.Module as it is.
          modules: (await compileWasmModules(code)).modules,
          mainModule: code.mainModule,
          // The loaded code's own: they decide its globals in the isolate.
          compatibilityDate: code.compatibilityDate,
          compatibilityFlags: code.compatibilityFlags,
          storagePrefix,
          storageName: storageName(id),
          legacyStorageName: legacyStorageName(id),
        } as never;
      const base = opts.siteBaseUrl.endsWith("/") ? opts.siteBaseUrl : `${opts.siteBaseUrl}/`;
      const dir = encodeURIComponent(`isolate-${id}`);
      for (const [name, m] of Object.entries(code.modules)) {
        await putLoadedModule(`${base}loaded-src/${dir}/${name}`, m, code);
      }
      return {
        url: `${base}loaded/${dir}/~/${code.mainModule}`,
        // Its modules, for its `import()` left to run time (site-loader.ts).
        moduleBase: `${base}loaded/${dir}/~/`,
        moduleNames: Object.keys(code.modules),
        consoleId: `isolate-${id}`,
        mainModule: code.mainModule,
        // The loaded code's own: they decide its globals in the isolate, as above.
        compatibilityDate: code.compatibilityDate,
        compatibilityFlags: code.compatibilityFlags,
        storagePrefix,
        storageName: storageName(id),
        legacyStorageName: legacyStorageName(id),
      } as never;
    },
  });
}
