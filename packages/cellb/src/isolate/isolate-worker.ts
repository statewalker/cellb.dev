/// <reference lib="webworker" />
// One loaded Worker in its own realm (a Dedicated Worker), served over its port.

import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { sahpoolOpener } from "../adapters/wasm-sqlite.js";
import { loadedCompat, type WorkerCode } from "../bindings/worker-loader.js";
import { browserModuleLoader, PROJECT_WORKERS_MODULE_SHIM } from "../project/browser-modules.js";
import * as emailModule from "../project/cloudflare-email.js";
import * as socketsModule from "../project/cloudflare-sockets.js";
import * as workersModule from "../project/cloudflare-workers.js";
import * as workflowsModule from "../project/cloudflare-workflows.js";
import { nodeCompatGlobals } from "../project/compat-flags.js";
import {
  installLoadedSiteGlobals,
  ownSiteGlobals,
  workersHostRegistry,
} from "../project/site-loader.js";
import { realmWorkerScope } from "../project/worker-scope.js";
import * as workersGlobals from "../project/workers-globals-module.js";
import { routeFunctionImports } from "./function-imports.js";
import { serveIsolate } from "./isolate.js";
import { isolatePoolName } from "./pool-name.js";
import type { PortLike } from "./protocol.js";
import { makeGlobalsWritable } from "./writable-globals.js";

// The channel to the host, from this worker's own methods, taken before the loaded code runs:
// Worker code may define a global `postMessage` (Kitesurf's window emulation does), and a port
// that looked `self.postMessage` up on each send would then post into it.
const hostChannel: PortLike = {
  postMessage: self.postMessage.bind(self) as PortLike["postMessage"],
  addEventListener: self.addEventListener.bind(self) as PortLike["addEventListener"],
  removeEventListener: self.removeEventListener.bind(self) as PortLike["removeEventListener"],
};
// This realm's own fetch, taken before a loaded Worker's globalOutbound replaces the global one
// (isolate.ts): SQLite's wasm comes from this site, not through the loaded code's outbound.
const realmFetch = globalThis.fetch;

(globalThis as Record<string, unknown>).__cellsWorkersModule = workersModule;
// The loaded Worker's own `env` and `exports` (serveIsolate binds the realm's scope to them).
const scope = realmWorkerScope();
workersHostRegistry({
  workersModule: {
    ...workersModule,
    env: scope.env,
    exports: scope.exports,
    waitUntil: scope.waitUntil,
  },
  emailModule,
  socketsModule,
  workflowsModule,
  ...workersGlobals,
  // workerd's, for the loaded code (statewalker/cellb.dev#530). The realm's own globals stay the
  // host's bytes (below): webrun-http-streams builds this realm's fetches with them.
  Headers: workersGlobals.WorkersHeaders,
  Request: workersGlobals.WorkersRequest,
  Response: workersGlobals.WorkersResponse,
  // A loaded Worker's `caches` has no cache behind it, as on workerd (`No Cache was configured`).
  caches: workersGlobals.workerCaches(scope.cacheBinding, workersGlobals.WorkersResponse),
});

// workerd lets Worker code assign its globals (Kitesurf's DOM shim sets `navigator` and
// `location`); this realm's getter-only ones become writable (writable-globals.ts).
makeGlobalsWritable();

// An `import()` in code the loaded Worker builds with `Function` resolves against its modules
// (function-imports.ts; the loader binds the resolution once the code is loaded).
routeFunctionImports();

// This worker is the loaded Worker's realm: its globals are the Workers ones (as on Node,
// src/isolate/node-entry.ts). Loaded code reads them as free names (partyserver builds its
// `new WebSocketPair()` and its 101 `Response` that way).
Object.assign(globalThis, {
  Request: workersGlobals.CellsRequest,
  Response: workersGlobals.CellsResponse,
  WebSocket: workersGlobals.WebSocket,
  CloseEvent: workersGlobals.CloseEvent,
  WebSocketPair: workersGlobals.WebSocketPair,
  WebSocketRequestResponsePair: workersGlobals.WebSocketRequestResponsePair,
  // workerd's Cache API, not this realm's (the browser's own Cache Storage).
  caches: workersGlobals.workerCaches(scope.cacheBinding, workersGlobals.WorkersResponse),
  Cache: workersGlobals.Cache,
  CacheStorage: workersGlobals.CacheStorage,
  DOMException: workersGlobals.DOMException,
});

/**
 * nodejs_compat_v2 (the loaded code's own date and flags): `process`, `Buffer` and `global` are
 * globals of this realm, which is the loaded Worker's alone; without it, they are none, as on
 * workerd.
 */
async function nodeGlobalsOf(
  code: Pick<WorkerCode, "compatibilityDate" | "compatibilityFlags">,
): Promise<void> {
  if (!nodeCompatGlobals(loadedCompat(code as WorkerCode))) return;
  (await import("../node-compat/install.js")).installNodeGlobals();
  (globalThis as Record<string, unknown>).global ??= globalThis;
}

/**
 * The loaded code's own date and flags decide the globals a site's modules read, as they decide
 * those of code sent as modules (below, browser-modules.ts): site-loader.ts's `ownSiteGlobals`,
 * whatever the project's flags (statewalker/cellb.dev#350, statewalker/cellb.dev#590,
 * statewalker/cellb.dev#554), its `fetch()` reading this realm's at each call, which a
 * globalOutbound replaces.
 */
async function siteGlobalsOf(load: {
  consoleId: string;
  mainModule: string;
  moduleBase: string;
  moduleNames: string[];
  compatibilityDate?: string;
  compatibilityFlags?: string[];
}): Promise<void> {
  await nodeGlobalsOf(load);
  // Its `Cloudflare` and its modules' `import.meta` (statewalker/cellb.dev#559): the site maps the
  // loaded modules' to these; this realm's `Cloudflare` is that one too.
  installLoadedSiteGlobals(load.consoleId, load, {
    names: load.moduleNames,
    base: load.moduleBase,
  });
  const g = globalThis as Record<string, any>;
  g.Cloudflare = g.__cellsLoadedCloudflares[load.consoleId];
  await ownSiteGlobals(load.consoleId, load, (input, init) => globalThis.fetch(input, init));
}

// The global console is left alone (the dev server's client logs here too): loaded modules
// get a console of their own that reports to the host.
serveIsolate(
  hostChannel,
  async (load: any, logs) => {
    const own = Object.assign(Object.create(console), {
      log: (...a: unknown[]) => logs("log", a),
      info: (...a: unknown[]) => logs("info", a),
      warn: (...a: unknown[]) => logs("warn", a),
      error: (...a: unknown[]) => logs("error", a),
      debug: (...a: unknown[]) => logs("debug", a),
    });
    if (load.url) {
      // The site's per-id module server binds `console` to __cellsLoadedConsoles[id].
      const g = globalThis as Record<string, any>;
      g.__cellsLoadedConsoles ??= {};
      g.__cellsLoadedConsoles[load.consoleId] = own;
      await siteGlobalsOf(load);
      return (await import(/* @vite-ignore */ load.url)) as Record<string, unknown>;
    }
    const code = {
      mainModule: load.mainModule,
      modules: load.modules,
      compatibilityDate: load.compatibilityDate,
      compatibilityFlags: load.compatibilityFlags,
    };
    await nodeGlobalsOf(code);
    return browserModuleLoader(PROJECT_WORKERS_MODULE_SHIM, {
      functionImports: true,
      ownRealm: true,
    })("isolate", code, (level, args) => logs(level, args));
  },
  {
    patchConsole: false,
    // Facets of the loaded code: SQLite on OPFS, one sahpool per loaded Worker.
    openSql: async (load: any) => {
      // sqlite3InitModule() starts fetching its wasm before it returns (Emscripten's
      // instantiateAsync): for that call alone, the global fetch is this realm's own.
      const global = globalThis.fetch;
      let init: Promise<any>;
      globalThis.fetch = realmFetch;
      try {
        init = (sqlite3InitModule as any)({ print() {}, printErr() {} });
      } finally {
        globalThis.fetch = global;
      }
      const sqlite3 = await init;
      const root = (await navigator.storage.getDirectory()) as FileSystemDirectoryHandle;
      const exists = (n: string) =>
        root.getDirectoryHandle(`.${n}`).then(
          () => true,
          () => false,
        );
      return sahpoolOpener(sqlite3, { name: await isolatePoolName(load, exists) });
    },
  },
);

// An exception no request awaits (a timer, ctx.abort() from one) is reported, and the isolate
// lives on, as in workerd and on Node (node-entry.ts). Left unhandled here, a browser would
// report it again in the realm that started this worker, as that realm's own uncaught error.
self.addEventListener("error", (e) => {
  e.preventDefault();
  console.error("Uncaught", e.error ?? e.message);
});
