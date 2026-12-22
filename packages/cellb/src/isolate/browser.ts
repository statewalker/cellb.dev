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
  /** Prefix of the OPFS SQLite pool each isolate keeps its facets in (one pool per loaded id). */
  storagePrefix?: string;
  /** A former prefix: a pool under it is still opened, where no pool has the current name. */
  legacyStoragePrefix?: string;
  /** The host's storage: facets of loaded code are logged and restored through it. */
  storage?: () => CellStorage | undefined;
}): ModuleLoader {
  const storageName = (id: string) =>
    `${opts.storagePrefix ?? "isolate"}-${id}`.replace(/[^\w.-]/g, "_");
  const legacyStorageName = (id: string) =>
    opts.legacyStoragePrefix
      ? `${opts.legacyStoragePrefix}-${id}`.replace(/[^\w.-]/g, "_")
      : undefined;
  return isolatedModuleLoader({
    storage: opts.storage,
    // Each isolate keeps its facets in an OPFS pool of its own (isolate-worker.ts).
    ownFacetFiles: true,
    spawn: () => {
      const script = opts.isolateScript;
      const w = typeof script === "function" ? script() : new Worker(script, { type: "module" });
      return { port: w as unknown as PortLike, terminate: () => w.terminate() };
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
        storageName: storageName(id),
        legacyStorageName: legacyStorageName(id),
      } as never;
    },
  });
}
