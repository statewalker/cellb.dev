// A worker thread hosting ONE loaded Worker (an isolate); see src/isolate/protocol.ts.
import * as nodeModule from "node:module";
import { getHeapStatistics } from "node:v8";
import { runInNewContext } from "node:vm";
import { parentPort } from "node:worker_threads";
import { nodeSqliteOpener } from "../adapters/node-sqlite.js";
import { findObjectDir } from "../adapters/workerd-data-dir.js";
import { loadedModuleShim, resolveModuleName } from "../bindings/module-registry.js";
import { cloudflareGlobal } from "../core/workerd-extensions.js";
import { compatibilityFlagsObject } from "../project/compatibility-flags.js";
import { warnThroughInspector } from "../project/node-runtime-warnings.js";
import { realmWorkerScope } from "../project/worker-scope.js";
import {
  Cache,
  CacheStorage,
  CellsRequest,
  CellsResponse,
  CloseEvent,
  currentWorkerDispatch,
  requestClassOf,
  responseClassOf,
  URLPattern,
  WebSocket,
  WebSocketPair,
  WebSocketRequestResponsePair,
  WorkerdMessageChannel,
  WorkersHeaders,
  WorkersResponse,
  workerCaches,
  workerEventGlobals,
  workersFetch,
} from "../project/workers-globals-module.js";
import type { RedirectPolicy } from "../ws/workers-fetch.js";
import { serveIsolate } from "./isolate.js";
import type { PortLike } from "./protocol.js";
import { makeGlobalsWritable } from "./writable-globals.js";

// An exception no request awaits (a timer, ctx.abort() from one) is reported, and the isolate
// lives on, as in a browser Dedicated Worker and workerd; Node would end the thread.
process.on("uncaughtException", (e) => console.error("Uncaught", e));

// workerd lets Worker code assign its globals (Kitesurf's DOM shim sets `navigator` and
// `location`); this realm's getter-only ones become writable (writable-globals.ts).
makeGlobalsWritable();

// workerd's warnings about the loaded Worker's code go to this thread's inspector
// (statewalker/cellb.dev#601).
warnThroughInspector();

// `import()` in code the loaded Worker builds with `Function` (Kitesurf imports page modules so)
// names its modules as on workerd, but no bundler saw it: this thread's module hooks resolve such
// a specifier against the loaded Worker's modules (the registry its bundle publishes) and load a
// shim that re-exports the bundled module. `registerHooks` is in Node 22.15 and later.
const LOADED = "cellb-loaded:";
type LoadedModules = { main: string; names: Set<string>; exportNames: Record<string, string[]> };
const registerHooks = (nodeModule as { registerHooks?: (hooks: object) => unknown }).registerHooks;
registerHooks?.({
  resolve(spec: string, context: { parentURL?: string }, next: (s: string, c: object) => unknown) {
    const loaded = (globalThis as { __cellbLoadedModules?: LoadedModules }).__cellbLoadedModules;
    const fromBundle = !context.parentURL || context.parentURL.startsWith("data:");
    const name =
      loaded && fromBundle ? resolveModuleName(spec, loaded.main, loaded.names) : undefined;
    if (name === undefined) return next(spec, context);
    return { url: LOADED + encodeURIComponent(name), shortCircuit: true };
  },
  load(url: string, context: object, next: (u: string, c: object) => unknown) {
    if (!url.startsWith(LOADED)) return next(url, context);
    const name = decodeURIComponent(url.slice(LOADED.length));
    const loaded = (globalThis as { __cellbLoadedModules?: LoadedModules }).__cellbLoadedModules;
    return {
      format: "module",
      shortCircuit: true,
      source: loadedModuleShim(name, loaded?.exportNames[name] ?? []),
    };
  },
});

// This thread is the loaded Worker's realm: its globals are the Workers ones, as in a browser
// isolate (src/isolate/isolate-worker.ts). A `Response` that takes `{ status: 101, webSocket }`
// and a `WebSocketPair` are what a Worker that accepts WebSockets needs.
Object.assign(globalThis, {
  Request: CellsRequest,
  Response: CellsResponse,
  CloseEvent,
  WebSocket,
  WebSocketPair,
  WebSocketRequestResponsePair,
  // A loaded Worker's `caches` has no cache behind it, as on workerd (`No Cache was configured`).
  caches: workerCaches(realmWorkerScope().cacheBinding, WorkersResponse),
  Cache,
  CacheStorage,
});
// workerd has `URLPattern` at every date: this thread's own, else (Node.js 22) the polyfill's, a
// property of the global object as workerd's (statewalker/cellb.dev#584).
if (typeof (globalThis as { URLPattern?: unknown }).URLPattern !== "function")
  Object.defineProperty(globalThis, "URLPattern", {
    value: URLPattern,
    writable: true,
    enumerable: false,
    configurable: true,
  });

// workerd's Headers, Request, Response and fetch() for the loaded code, whose bundle reads them
// here (nodeIsolatedLoader injects them): header values and status texts of any text
// (statewalker/cellb.dev#530). The realm's own globals above keep the host's bytes, since
// webrun-http-streams builds this thread's requests and responses with them.
// The realm's fetch() as serveIsolate sets it for the load (a Fetcher, blocked, or the host's).
const realmFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);
// Its EventTarget, AbortController, AbortSignal, MessageChannel and global scope's
// addEventListener, dispatchEvent, reportError and queueMicrotask, as workerd's: listeners'
// exceptions under the loaded code's own spec_compliant_dispatch_exceptions, reported at its
// global scope (serveIsolate sets this realm's Worker at the load; statewalker/cellb.dev#600).
const events = workerEventGlobals(() => currentWorkerDispatch() ?? unloaded(), {
  MessageChannel: WorkerdMessageChannel,
});
function unloaded(): never {
  throw new Error("the loaded Worker is not loaded yet");
}
(globalThis as Record<string, unknown>).__cellsIsolateGlobals = {
  Headers: WorkersHeaders,
  // Each read by the loaded code's own date and flags (nodeIsolatedLoader's policy): methods,
  // `cache` (refused without cache_option_enabled), `redirect: "error"`, bodies.
  requestClassOf,
  responseClassOf,
  fetchOf: (policy: RedirectPolicy) => workersFetch(realmFetch, policy),
  // Its event targets, AbortController and AbortSignal included: workerd's, whose listeners'
  // exceptions follow the loaded code's own flags (over ws/workers-abort.ts's abort reasons).
  ...events,
  // The loaded Worker's own `Cloudflare` for its compiled flags, as workerd gives each Worker
  // (statewalker/cellb.dev#559): its bundle's, and this realm's global, the realm being its own.
  cloudflareOf: (flags: string[]) => {
    const on = new Set(flags);
    const own = cloudflareGlobal(compatibilityFlagsObject(on), {
      toStringTag: on.has("set_tostring_tag"),
    });
    (globalThis as Record<string, unknown>).Cloudflare = own;
    return own;
  },
};

const usedMemory = () => {
  const { used_heap_size, external_memory } = getHeapStatistics();
  return used_heap_size + external_memory;
};
/**
 * V8's full garbage collection, in the contexts made while its flag is set: the host sets it, for
 * good, before it starts the first thread with a memory limit (one flag for all threads). The
 * loaded code does not see it.
 */
let collect: (() => void) | undefined;
if ("gc" in globalThis) Reflect.set(globalThis, "gc", undefined); // it cannot be deleted
function liveMemory(): number {
  collect ??= runInNewContext("globalThis.gc") as typeof collect;
  if (!collect) return 0; // what is garbage is not known: no Worker ends for it
  // The first frees the ArrayBuffers it finds unused on another thread; the second waits for that.
  collect();
  collect();
  return usedMemory();
}

serveIsolate(
  parentPort as unknown as PortLike,
  async ({ source }) =>
    import(`data:text/javascript;base64,${Buffer.from(source ?? "").toString("base64")}`),
  // Facets of the loaded code keep their SQLite here: files under `dataDir` when the host
  // gives one, else temporary files (lost with the isolate, as in memory). The isolate logs
  // every commit's pages to its host, so they are read from the WAL, not from an image.
  // In `dataDir`, a facet's file is named by its key in the host (the parent's facet key), as a
  // facet of the project's own class is (statewalker/cellb.dev#438): the same name whatever
  // loaded Worker or isolate serves it, and the same cell as the bucket's stream of it. The
  // isolate's other databases (its runtime's alarm index) have no key in the host: they stay
  // temporary, never the host's own files of the same name.
  {
    memory: { used: usedMemory, live: liveMemory },
    openSql: (load, hostKey, host) => {
      const temporary = nodeSqliteOpener(undefined, { pageCapture: true });
      if (!load?.dataDir) return temporary;
      const dataDir = load.dataDir;
      const files = nodeSqliteOpener(dataDir, { pageCapture: true });
      // In workerd's layout (statewalker/cellb.dev#274) beside its parent, where the host placed it.
      const placed = new Set<string>();
      const place = (key: string) => {
        const [storage, id] = key.split("/");
        if (!placed.has(storage)) {
          const dir = findObjectDir(dataDir, id);
          if (dir) {
            files.namespace?.(storage, dir, { dir, adopt: true });
            placed.add(storage);
          }
        }
      };
      return Object.assign(
        (cellKey: string) => {
          const key = hostKey(cellKey);
          if (key === undefined) return temporary(cellKey);
          place(key);
          return files(key);
        },
        {
          // A facet of a facet deleted here: its files go as the host removes its own facets'
          // (only where the host does: with no log of them elsewhere).
          decidesFacetDeletes: true,
          deleteFacet(cellKey: string) {
            const key = hostKey(cellKey);
            if (key === undefined || !host.removesFacets(cellKey)) return undefined;
            place(key);
            return files.deleteFacet?.(key);
          },
        },
      );
    },
  },
);
