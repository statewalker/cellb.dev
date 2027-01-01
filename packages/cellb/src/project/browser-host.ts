import type { FilesApi } from "@statewalker/webrun-files";
import { BrowserFilesApi } from "@statewalker/webrun-files-browser";
import { installLtxVfs } from "../adapters/ltx-vfs.js";
import { opfsPoolFileNames } from "../adapters/opfs-pool-names.js";
import { layoutPath } from "../adapters/pool-layout-files.js";
import {
  sahpoolOpener,
  tuneCellConnection,
  WasmSqliteDriver,
  wasmMemoryOpener,
} from "../adapters/wasm-sqlite.js";
import type { AssetFiles } from "../bindings/assets.js";
import type { BrowserRunOptions } from "../bindings/browser-run.js";
import {
  adoptCacheEntries,
  CacheDirectory,
  type CacheService,
} from "../bindings/cache-directory.js";
import { opfsCacheOpener, webCacheLocks } from "../bindings/cache-locks.js";
import { moveDiskBlobs } from "../bindings/disk-blobs.js";
import type { WorkersAiOptions } from "../bindings/workers-ai.js";
import { celldBucket } from "../bucket/celld-cells.js";
import { idbObjectStore } from "../bucket/idb-object-store.js";
import { filesApiObjectStore, type ObjectStore } from "../bucket/object-store.js";
import { s3ObjectStore } from "../bucket/s3-object-store.js";
import { workerdBucket } from "../bucket/workerd-cells.js";
import type { ContainerEngine } from "../container.js";
import type { AccessOptions } from "../core/access.js";
import {
  setRealmWorkerDispatch,
  type WorkerDispatch,
  workerDispatch,
  workerEventGlobals,
} from "../core/dispatch-exceptions.js";
import {
  guardedFetch,
  hostFetch,
  type NetworkOptions,
  type WorkerNetwork,
  workerNetwork,
} from "../core/network.js";
import type { StorageFormat } from "../core/object-tables.js";
import type { CellRuntimeOptions, WorkerModule } from "../core/runtime.js";
import {
  bucketFormatOf,
  chooseStorageFormat,
  combinedFormat,
  storedFormatOf,
} from "../core/storage-format.js";
import { setRealmCloudflare } from "../core/workerd-extensions.js";
import { browserIsolatedLoader } from "../isolate/browser.js";
import { type LtxObjectsOpen, ltxObjectsClient } from "../ltx/ltx-objects.js";
import type { LtxStoreFiles } from "../ltx/ltx-page-server.js";
import { installAsyncContext } from "../node-compat/async_hooks.js";
import { installNodeGlobals, setRealmProcessVersion } from "../node-compat/install.js";
import type { OpenCellSql } from "../ports.js";
import { browserClusterNode } from "../workerd-peer/browser-peers.js";
import { type ClusterCacheBucket, clusterCache } from "../workerd-peer/cluster-cache.js";
import type { WorkerdCluster } from "../workerd-peer/peers.js";
import type { ClusterTransport } from "../workerd-peer/relay.js";
import { workersFetch } from "../ws/workers-fetch.js";
import { browserModuleLoader, PROJECT_WORKERS_MODULE_SHIM } from "./browser-modules.js";
import { type BundleGlobals, realmRequireHost } from "./bundle-builtins.js";
import { REALM_NETWORK, REALM_SOCKET_FLAGS } from "./cloudflare-sockets.js";
import * as workersModule from "./cloudflare-workers.js";
import { bundleImportFrom, importModuleSource } from "./dynamic-import.js";
import { importMetaShaper } from "./import-meta.js";
import type { ServiceResolver } from "./service-bindings.js";
import {
  siteBuiltinModule,
  siteModuleLoader,
  siteRequireBuiltin,
  workersHostRegistry,
} from "./site-loader.js";
import { hiddenGlobalsOf, workerGlobalsFlagsOf } from "./worker-globals-flags.js";
import { afterMicrotasks, type WorkerScope, workerScope } from "./worker-scope.js";
import { workerdCreateRequire } from "./workerd-require.js";
import * as workersGlobals from "./workers-globals-module.js";
import { beaconSender, navigatorGlobals } from "./workers-navigator.js";
import {
  bundlesNodePolyfills,
  cloudflareGlobalOf,
  compatibilityFlagsOf,
  createProjectRuntime,
  dispatchExceptionPolicyOf,
  enhancedErrorSerialization,
  handlesCrossRequestPromises,
  loadProjectBindings,
  loadTimeEnv,
  navigatorFlagsOf,
  populatesProcessEnv,
  processEnvOf,
  processVersionOf,
  redirectsOf,
  socketFlagsOf,
  type WranglerConfig,
  webSocketFlagsOf,
} from "./wrangler.js";

export { populatesProcessEnv, processEnvOf };

/**
 * Where a browser-hosted project keeps its cells when they must outlive the page or move to
 * other nodes: a workerd cluster's bucket (`format`), or a celld fleet's (deprecated). Cells,
 * facets and alarms are then exactly as that format keeps them, and R2 objects live in it too,
 * so the same cells can be served by this browser, by other browsers and by workerd (or celld)
 * nodes, in turn.
 *
 * - `s3`: an S3-compatible bucket, reached directly (the bucket must allow CORS for the page's
 *   origin: methods GET/PUT/DELETE/HEAD, request headers `authorization`, `content-type`,
 *   `x-amz-*`, `if-match`, `if-none-match`; exposed headers `etag`, `last-modified`,
 *   `x-amz-meta-celld-r2`) or through a same-origin proxy (`endpoint` = the proxy,
 *   `signAs` = the real endpoint: SigV4 signs the real host and path).
 * - `opfs`: a bucket in this origin's OPFS — persistence without a server. Conditional writes
 *   are atomic only within one writer, so one tab or worker at a time should own its cells.
 * - `store`: any ObjectStore.
 */
export type BrowserBucket = BucketKind & {
  /**
   * How cells are kept in the bucket: workerd's cluster layout (`workerdBucket`: snapshots and
   * per-commit batches of SQLite pages, gzipped Cap'n Proto), so a bucket workerd instances
   * share, or celld's layout (deprecated). Default: the one the bucket holds (a celld fleet's is
   * kept, with a deprecation warning: its conversion is to come, statewalker/cellb.dev#326), else
   * the OPFS pool's, else workerd's. Not for an `ltx` directory, which is celld's LTX.
   */
  format?: StorageFormat;
  /**
   * With workerd's format: this browser as a live node of the workerd cluster (alongside workerd
   * instances and CellB nodes). It calls objects other nodes own and serves its own to them
   * through a relay that pipes its sessions to their TCP cluster ports: `bridge` names one by
   * WebSocket URL (`attachClusterBridge` from `@statewalker/cellb/node`, e.g. `/cluster` on the
   * page's server), or `relay` opens one over another webrun-wire pipe (a MessagePort to a page
   * or worker running `serveClusterRelay`). `key` is the cluster's key (workerd's
   * WORKERD_CLUSTER_KEY); the relay never sees it.
   */
  cluster?: {
    key: string;
    /** The relay's WebSocket URL (`/cluster` on the page's server, say). */
    bridge?: string;
    /** Or a relay over another webrun-wire pipe: `() => relayTransport(port)` (a MessagePort). */
    relay?: () => Promise<ClusterTransport>;
  };
};
type BucketKind =
  | {
      s3: {
        endpoint: string;
        signAs?: string;
        bucket: string;
        prefix?: string;
        region?: string;
        accessKeyId: string;
        secretAccessKey: string;
      };
      node: string;
      leaseTtlMs?: number;
    }
  | { opfs: string; node: string; leaseTtlMs?: number }
  /**
   * `idb`: a bucket in this origin's IndexedDB (atomic conditional writes across tabs and
   * workers). Cells run in the worker's OPFS pool, as without a bucket, and persist through the
   * bucket's page-level logs (in memory only where OPFS has no synchronous access).
   */
  | { idb: string; node: string; leaseTtlMs?: number }
  /**
   * `ltx`: cells as celld keeps them, LTX files (a snapshot and one file per commit) in an OPFS
   * directory, read page by page (a SQLite VFS over a store worker): no OPFS pool, and a
   * cell's memory is its page cache, not its database. A cell is folded into one snapshot
   * (streamed) past `compactAfter` files (default 64), or once the files after its snapshot hold
   * more than half of it. See docs/browser-host.md.
   */
  | {
      ltx: string;
      node: string;
      leaseTtlMs?: number;
      compactAfter?: number;
      /**
       * The cells' FilesApi in the store worker. A preset on OPFS directory `ltx`: synchronous
       * handles (default, `opfs-sync`), OPFS's asynchronous API (`opfs`), or memory (nothing
       * kept). Or the app's own FilesApi, opened before cellb starts: `{ port }` from
       * `filesApiPort(files)` (served where the app opened it), or `{ module, args }` (built in
       * the store worker). `ltx` then names the storage (the scope of the cells' Web Locks).
       * A port is transferred to the store worker, so it serves one runtime: give each
       * `browserProjectRuntime` a new `filesApiPort`.
       */
      files?: LtxStoreFiles;
      /**
       * A store already running elsewhere (`serveLtxStore(files)`, on the page): no store
       * worker; the VFS sends its reads and commits there. `files` is then ignored. One store
       * per runtime; the app calls its `close()` when the runtime ends.
       */
      ltxStore?: { sab: SharedArrayBuffer; port: MessagePort };
    }
  | { store: ObjectStore; node: string; leaseTtlMs?: number };

export interface BrowserProjectOptions {
  config: WranglerConfig;
  /** How long (ms) an idle object stays in memory (`CellRuntimeOptions.hibernateAfterMs`). */
  hibernateAfterMs?: number | false;
  /** The host's own log (`ProjectHost.log`: workerd serve's diagnostics); default `console.warn`. */
  log?: (message: string) => void;
  /** On `close()`, how long (ms) work in flight may finish (`CellRuntimeOptions.closeGraceMs`). */
  closeGraceMs?: number;
  /**
   * The objects' format when `bucket` names none: ids and tables. Default: the one the bucket,
   * else the OPFS pool, holds already (celld's, deprecated, is kept with a warning through
   * `log`), else workerd's; an `ltx` directory's, celld's (core/storage-format.ts).
   */
  format?: StorageFormat;
  /** Cells to write into the OPFS pool before the runtime opens any (#199). */
  importCells?: { files: readonly [string, Uint8Array][]; overwrite?: boolean };
  /**
   * The project's Worker code, imported in this realm once its Workers globals (and with
   * nodejs_compat `Buffer` and `process`) are installed:
   * - `bundle`: one ES module built for browsers (`bundleWorkerForBrowser`), whose
   *   `cloudflare:workers` is `PROJECT_WORKERS_MODULE_SHIM` and whose Workers globals read
   *   `globalThis.__cellsGlobals`
   *   (`null`: the project has no `main`). Worker Loader code becomes Blob-URL modules.
   * - `site`: the base URL of the project's site (`createProjectSite`, hosted by
   *   webrun-site-host). `main` and Worker Loader code are imported from it.
   */
  code: { bundle: string | null } | { site: string };
  /**
   * A Dedicated Worker script that serves one loaded Worker (`serveIsolate`): Worker Loader
   * code then runs isolated, one Dedicated Worker per loaded Worker, as celld's isolates.
   * The package ships one: `@statewalker/cellb/isolate-worker`. A function instead starts the
   * Dedicated Worker itself (`() => new Worker(new URL(…, import.meta.url), { type: "module" })`,
   * a form bundlers follow).
   */
  isolateScript?: URL | (() => Worker);
  /**
   * With `isolateScript`: whether the Worker loaded under `id` (`LOADER.get(id, …)`) gets a Dedicated
   * Worker. One that does not runs in this realm, as without `isolateScript`: the facets of its
   * classes keep their data in `pool`, and code that never yields stops this realm. For a host whose
   * loaded code is partly its own. Default: every loaded Worker gets one.
   */
  isolates?(id: string): boolean;
  /** An initialized SQLite WASM module (`@sqlite.org/sqlite-wasm`). */
  sqlite3: unknown;
  /** OPFS sahpool name for this host's SQLite files (one pool per worker). */
  pool: string;
  /**
   * For one shard of a project: every shard's OPFS pool, `pool` among them. A format no option
   * names is then the one their data holds together, so that every shard computes the same ids
   * (a shard whose pool is empty does not take workerd's while another's holds celld's); the
   * others' names are read without opening their pools (adapters/opfs-pool-names.ts). The first
   * pool's shard warns of celld's format, once for all.
   */
  shardPools?: string[];
  /** OPFS directory for the project's FilesApi (Workers' fs-like bindings, R2 without bucket). */
  filesDir: string;
  /**
   * The OPFS directory of the Cache API's cache, which every runtime of the project uses at once
   * (its shards and tabs: one cache, as `workerd serve` keeps one per Worker for all its
   * threads), each entry reached under its Web Lock. The entries the runtime kept in `filesDir`
   * move in when it starts. Without it, the runtime's own cache, in `filesDir`'s `cache/`.
   */
  cacheDir?: string;
  assetFiles?: AssetFiles;
  bucket?: BrowserBucket;
  /**
   * Cells this runtime does not host: where to send their events (a `Send` over a MessagePort
   * to the runtime that hosts them, `linkOverPort`), or undefined to host the cell here. With
   * one runtime per worker and `shardOf` as the placement, cells run in parallel threads.
   */
  route?: CellRuntimeOptions["route"];
  /**
   * Where the projects its `services` to other scripts name run, asked per call (the fragment
   * host's shards give it, #192); without it such bindings are reported unsupported.
   */
  services?: ServiceResolver;
  /**
   * The name other projects reach this one by (a fragment's id): their Durable Objects store its
   * stubs under it (#651). Default: the configuration's `name`.
   */
  serviceName?: string;
  /**
   * On an `ltx` bucket shared by several runtimes (the shards of one project): a name that keeps
   * this runtime's own databases (`__cellb/alarms`, `__cellb/cron`) apart from the other
   * runtimes', which would otherwise wait on one another's cell locks
   * (statewalker/cellb.dev#185). The shard launchers set it when there is more than one shard;
   * a single runtime keeps the plain names, so its stored data stays where it was.
   */
  ownDatabasesScope?: string;
  /** The OpenAI-compatible endpoint behind the project's `ai` binding (Workers AI). */
  ai?: WorkersAiOptions;
  /** The CDP browser endpoint behind the project's `browser` binding (Browser Run). */
  browser?: BrowserRunOptions;
  /** The container engine for the project's `containers` (e.g. Wasmer, from @statewalker/cellb-containers). */
  containers?: ContainerEngine;
  /**
   * The addresses Worker code's global `fetch()`, `connect()` and `new WebSocket(url)` may reach
   * (workerd's internet service): by default public ones only, as `workerd serve`; `{ allow:
   * ["public", "private"] }` (`PRIVATE_NETWORK`) adds loopback and private addresses. A tab
   * knows the addresses of IP literals and `localhost` only; other names pass.
   */
  network?: NetworkOptions;
  /**
   * Cloudflare Access, which fills the Worker's `ctx.access`: `{ team, aud }` for a host real
   * Access stands in front of (each request needs Access's JWT, checked here, else 403), or
   * `"dev"` for the identity the project's `access.dev` invents, as `wrangler dev`. A host's
   * option only. Default: none, and `ctx.access` is undefined.
   */
  access?: AccessOptions;
}

/** An OPFS directory beside a pool, recording its databases' sessions (workerdBucket). */
async function localCopiesOf(pool: string): Promise<ObjectStore> {
  const root = await navigator.storage.getDirectory();
  return filesApiObjectStore(
    new BrowserFilesApi({
      rootHandle: await root.getDirectoryHandle(`${pool}-copies`, { create: true }),
    }),
    "",
  );
}

/** A bucket as messages name it. */
function bucketName(b: BrowserBucket): string {
  if ("s3" in b)
    return `bucket s3://${b.s3.bucket}${b.s3.prefix ? `/${b.s3.prefix}` : ""} at ${b.s3.endpoint}`;
  if ("opfs" in b) return `OPFS bucket "${b.opfs}"`;
  if ("idb" in b) return `IndexedDB bucket "${b.idb}"`;
  return "the project's bucket";
}

/**
 * The format of a browser runtime: named (the bucket's, or the project's), else an `ltx`
 * directory's (celld's: its layout is celld's LTX), else the one the bucket holds, else the one
 * the OPFS pool holds (with `shardPools`, the one every shard's pool holds together), else
 * `CELLB_STORAGE_FORMAT`, else workerd's (core/storage-format.ts).
 */
/**
 * The Cache API's cache the runtimes of a project share in a browser: the OPFS directory `dir`,
 * each entry under its Web Lock and read from one version of its file (bindings/cache-locks.ts).
 * The entries a runtime kept in its own files (`own`'s `cache/`) move in first, each under its
 * lock, written beside its place and moved into it before it leaves `own`: one already there
 * stays.
 */
async function sharedBrowserCache(
  root: FileSystemDirectoryHandle,
  dir: string,
  own: FilesApi,
): Promise<CacheService> {
  const handle = await root.getDirectoryHandle(dir, { create: true });
  const files = new BrowserFilesApi({ rootHandle: handle });
  const lock = webCacheLocks(`cellb:cache:${dir}`);
  if (await own.exists("/cache")) await adoptCacheEntries(own, "/cache", files, "", lock);
  return new CacheDirectory(files, { root: "", lock, open: opfsCacheOpener(handle) });
}

async function browserFormatOf(
  opts: BrowserProjectOptions,
  store: ObjectStore | undefined,
  openSql: OpenCellSql,
): Promise<StorageFormat> {
  const named = opts.bucket?.format ?? opts.format;
  if (named) return named;
  if (opts.bucket && "ltx" in opts.bucket) return "celld";
  const held = store && opts.bucket ? await bucketFormatOf(store) : undefined;
  if (held && opts.bucket)
    return chooseStorageFormat(
      undefined,
      () => ({ format: held, name: bucketName(opts.bucket as BrowserBucket) }),
      opts.log,
    );
  const script = opts.config.name ?? "worker";
  const own = openSql.storedData?.(script);
  const siblings = (opts.shardPools ?? []).filter((p) => p !== opts.pool);
  if (!siblings.length) return chooseStorageFormat(undefined, () => own, opts.log);
  const theirs = await Promise.all(
    siblings.map(async (pool) => {
      const names = await opfsPoolFileNames(pool);
      return names && storedFormatOf(names.map(layoutPath), script);
    }),
  );
  const pools = opts.shardPools ?? [];
  return chooseStorageFormat(
    undefined,
    () => ({
      format: combinedFormat([own?.format, ...theirs]),
      name: `OPFS pools ${pools.map((p) => `"${p}"`).join(", ")}`,
    }),
    pools[0] === opts.pool ? opts.log : () => {},
  );
}

async function bucketStore(b: BrowserBucket): Promise<ObjectStore> {
  if ("store" in b) return b.store;
  if ("s3" in b) return s3ObjectStore({ region: "us-east-1", ...b.s3 });
  if ("idb" in b) return idbObjectStore(b.idb);
  if ("ltx" in b) throw new Error("an ltx directory is cell storage, not a bucket");
  const root = await navigator.storage.getDirectory();
  return filesApiObjectStore(
    new BrowserFilesApi({ rootHandle: await root.getDirectoryHandle(b.opfs, { create: true }) }),
    "",
  );
}

/**
 * Cells on the LTX VFS: each cell is a SQLite database whose main file is its LTX files, read
 * page by page (src/adapters/ltx-vfs.ts) from a store: a store worker of this worker's own (on
 * OPFS, memory, or the app's FilesApi through a port or a module), or a store the app runs
 * elsewhere (`ltxStore`).
 */
export async function ltxOpener(
  sqlite3: unknown,
  dir: string,
  compactAfter?: number,
  files?: LtxStoreFiles,
  ltxStore?: { sab: SharedArrayBuffer; port: MessagePort },
) {
  let sab: SharedArrayBuffer;
  let post: (m: unknown, transfer?: Transferable[]) => void;
  let release: () => void;
  if (ltxStore) {
    // The store runs elsewhere (serveLtxStore): only the VFS here.
    sab = ltxStore.sab;
    const port = ltxStore.port;
    post = (m, transfer = []) => port.postMessage(m, transfer);
    release = () => port.close();
  } else {
    const store = new Worker(
      new URL(
        "../ltx/ltx-store-worker.ts",
        import.meta.url,
      ) /* `.js` in dist/ (scripts/build.mjs) */,
      { type: "module" },
    );
    sab = new SharedArrayBuffer(8 + 16 * 65536); // room for a read-ahead run of 64 KiB pages
    // Wait until the store worker runs before any synchronous call: a nested worker is started
    // (its script fetched) through this worker's event loop, which Atomics.wait would block.
    const ready = new Promise<void>((resolve, reject) => {
      store.addEventListener("message", (e) => {
        if (e.data?.op === "ready") resolve();
        else if (e.data?.op === "failed")
          reject(new Error(`ltx store worker: ${e.data.error as string}`));
      });
      store.addEventListener("error", (e) => reject(new Error(`ltx store worker: ${e.message}`)));
    });
    // A port to the app's FilesApi moves on to the store worker.
    const transfer = files && typeof files === "object" && "port" in files ? [files.port] : [];
    try {
      store.postMessage({ op: "init", sab, dir, compactAfter, files }, transfer);
      await ready;
    } catch (err) {
      store.terminate(); // a store worker that did not start is not left behind
      throw err;
    }
    post = (m, transfer = []) => store.postMessage(m, transfer);
    release = () => store.terminate();
  }
  // The objects beside the cells, which every runtime over the store reads (`services/`: KV's
  // values over 64 KiB), on a port of their own (ltx-objects.ts, statewalker/cellb.dev#541).
  const channel = new MessageChannel();
  post({ op: "objects", port: channel.port2 } satisfies LtxObjectsOpen, [channel.port2]);
  const objects = ltxObjectsClient(channel.port1);
  const { name, holds } = installLtxVfs(sqlite3, { sab, post });
  const s3 = sqlite3 as { oo1: { DB: new (o: Record<string, unknown>) => any } };
  const open = (cellKey: string) => {
    const db = new s3.oo1.DB({ filename: cellKey, vfs: name, flags: "c" });
    tuneCellConnection(sqlite3, db);
    db.exec("PRAGMA journal_mode=MEMORY; PRAGMA synchronous=FULL;");
    // SQLite's C API for inTransaction() only (no page hook or session capture on this VFS).
    return new WasmSqliteDriver(db, undefined, undefined, (sqlite3 as { capi: never }).capi);
  };
  return Object.assign(open, {
    release() {
      objects.close();
      release();
    },
    reserve: async (n: number) => n,
    /** Whether the directory holds the cell, from the store's listing (the cell not opened). */
    holds: async (cellKey: string) => holds(cellKey),
    /** The store's objects beside the cells, as a bucket every runtime over it reads. */
    objects: objects as ObjectStore,
  });
}

/** Renames the runtime's own databases (`__cellb/<name>` → `__cellb/<scope>/<name>`). */
function scopeOwnDatabases<T extends (cellKey: string) => unknown>(open: T, scope?: string): T {
  if (!scope) return open;
  const scoped = (cellKey: string) =>
    open(cellKey.startsWith("__cellb/") ? `__cellb/${scope}/${cellKey.slice(8)}` : cellKey);
  return Object.assign(scoped, open) as T;
}

/** Installs the Workers globals the code reads, then imports its `main`. */
async function importWorkerCode(
  config: WranglerConfig,
  code: BrowserProjectOptions["code"],
  scope: WorkerScope,
  internet: { network: WorkerNetwork; fetch: typeof fetch },
  dispatch: WorkerDispatch,
): Promise<WorkerModule> {
  // nodejs_compat, or nodejs_als alone, whose node:async_hooks rides on the polyfills.
  const nodeCompat = bundlesNodePolyfills(config);
  if (nodeCompat) {
    installNodeGlobals();
    // node:* for bundles built with cellbHostModule (another bundler than bundleWorkerForBrowser);
    // loaded after installNodeGlobals(), as the npm `util` polyfill reads `process`.
    (globalThis as Record<string, unknown>).__cellsNodeModules = (
      await import("../node-compat/browser-registry.js")
    ).nodeRegistryEntries;
    // The Node.js version workerd reports for the project's flags: the bundle's own `process`
    // reads it when evaluated; a site's modules use this realm's.
    (globalThis as Record<string, unknown>).__cellsProcessVersion = processVersionOf(config);
    setRealmProcessVersion(processVersionOf(config));
    if (populatesProcessEnv(config)) {
      const env = processEnvOf(config);
      // The bundle's own `process` reads it when evaluated; a site's modules use this realm's.
      (globalThis as Record<string, unknown>).__cellsProcessEnv = env;
      Object.assign((globalThis as { process: { env: Record<string, string> } }).process.env, env);
    }
    // node:async_hooks: continuations carry their AsyncLocalStorage stores (with AsyncContext
    // the engine does, and this installs nothing). The code's awaits are lowered so that they go
    // through them: by bundleWorkerForBrowser for a bundle, by createProjectSite (nodeCompat) for
    // a site's modules.
    installAsyncContext();
  }
  // workerd's Response, reading the project's flags: bodies (iterables), status texts
  // (`pedantic_wpt`).
  const Response = workersGlobals.responseClassOf(
    redirectsOf(config),
    webSocketFlagsOf(config).pedanticWpt,
  );
  const globals = {
    ...workersGlobals,
    // EventTarget, AbortController, AbortSignal, MessageChannel and the global scope's
    // addEventListener/dispatchEvent/reportError: listeners' exceptions as workerd deals with
    // them (spec_compliant_dispatch_exceptions), at this realm's global.
    ...workerEventGlobals(() => dispatch),
    Headers: workersGlobals.WorkersHeaders,
    // workerd's Request, reading the project's flags: methods, `cache` modes (the field refused
    // without cache_option_enabled), `redirect: "error"`, bodies (iterables).
    Request: workersGlobals.requestClassOf(redirectsOf(config)),
    // Errors in the project's enhanced_error_serialization mode (core/error-serialization.ts).
    structuredClone: workersGlobals.structuredCloneFor(enhancedErrorSerialization(config)),
    Response,
    // The Worker's own `caches` (its scope's), its matches of its `Response`.
    caches: workersGlobals.workerCaches(scope.cacheBinding, Response),
    WebSocketPair: workersGlobals.webSocketPairClass(webSocketFlagsOf(config)),
    // workerd's unimplemented importScripts without no_global_importscripts, else none (not the
    // realm's own).
    importScripts: workerGlobalsFlagsOf(config).importScripts
      ? workersGlobals.unimplementedImportScripts
      : undefined,
    // The classes its flags leave out (MessageChannel and MessagePort, the Performance classes),
    // and EventCounts, which workerd never has: none, not the realm's.
    ...hiddenGlobalsOf(workerGlobalsFlagsOf(config)),
    // Its timers: numbers, or node:timers' Timeout objects under enable_nodejs_global_timers,
    // over the gated ones (core/workerd-timers.ts).
    ...workersGlobals.hostTimerGlobals(workerGlobalsFlagsOf(config).nodejsGlobalTimers),
    WebSocket: workersGlobals.workersWebSocketWithin(
      internet.network,
      webSocketFlagsOf(config).pedanticWpt,
      webSocketFlagsOf(config).standardBinaryType,
    ),
    fetch: internet.fetch,
    // Worker code's `Promise.withResolvers` (scheduler.ts's TIMERS_MODULE_SOURCE): the realm's own
    // without handle_cross_request_promise_resolution.
    gatedWithResolvers: handlesCrossRequestPromises(config)
      ? workersGlobals.gatedWithResolvers
      : undefined,
    // workerd's navigator (workers-navigator.ts), whose beacons go through the internet service.
    ...navigatorGlobals(navigatorFlagsOf(config), beaconSender(internet.fetch, scope.waitUntil)),
    // The project's own `Cloudflare`, and its modules' `import.meta`, for its compiled flags.
    Cloudflare: cloudflareGlobalOf(compatibilityFlagsOf(config)),
    importMeta: importMetaShaper(compatibilityFlagsOf(config)),
  };
  // Code outside the project's that reads the realm's `Cloudflare` sees the project's.
  setRealmCloudflare(globals.Cloudflare);
  // cloudflare:sockets' connect() of this realm's Worker code, with its project's flags.
  (globalThis as Record<symbol, unknown>)[REALM_NETWORK] = internet.network;
  (globalThis as Record<symbol, unknown>)[REALM_SOCKET_FLAGS] = socketFlagsOf(config);
  // The bundle's injected globals read them, and a site's `scheduler` (SCHEDULER_EXPRESSION) its
  // gated setTimeout.
  (globalThis as Record<string, unknown>).__cellsGlobals = globals;
  // Whether this realm's Worker runs at global scope, for its connect() (cloudflare-sockets.ts).
  (globalThis as Record<string, unknown>).__cellsProjectScope = scope;
  if ("site" in code) {
    // The `require()` of node:module's createRequire() as workerd's (statewalker/cellb.dev#558).
    const own = globals as BundleGlobals & Record<string, unknown>;
    own.createRequire = workerdCreateRequire(
      compatibilityFlagsOf(config),
      realmRequireHost(own, siteRequireBuiltin),
    );
    workersHostRegistry({
      workersModule,
      projectWorkersModule: {
        ...workersModule,
        env: scope.env,
        exports: scope.exports,
        waitUntil: scope.waitUntil,
      },
      loadedPrefix: `${code.site}loaded/`,
      emailModule: await import("./cloudflare-email.js"),
      socketsModule: await import("./cloudflare-sockets.js"),
      workflowsModule: await import("./cloudflare-workflows.js"),
      ...globals,
      // Loaded on demand, after installNodeGlobals(): the npm `util` polyfill reads `process`
      // when it is imported.
      node: nodeCompat
        ? (await import("../node-compat/browser-registry.js")).nodeRegistryEntries
        : undefined,
      projectNodeModule: nodeCompat
        ? (await import("../node-compat/module.js")).moduleOf(
            own.createRequire as (from: string | URL) => unknown,
          )
        : undefined,
    });
    if (!config.main) return { default: {} };
    const main = `${code.site}modules/~/${config.main}`;
    // An `import()` left to run time in the project's modules (site.ts) as workerd serve's one
    // module resolves it, the built-ins as the site's registry gives them (statewalker/cellb.dev#557).
    own.importFrom = bundleImportFrom(
      compatibilityFlagsOf(config),
      () => import(/* @vite-ignore */ main),
      siteBuiltinModule,
    );
    return publishedMain(own, await import(/* @vite-ignore */ main));
  }
  const g = globalThis as Record<string, unknown>;
  g.__cellsWorkersModule = workersModule;
  // `__cellsProjectScope` (above): `env` and `exports` of the bundle's cloudflare:workers too.
  if (!code.bundle) return { default: {} };
  const url = URL.createObjectURL(new Blob([code.bundle], { type: "text/javascript" }));
  // An `import()` the bundle leaves to run time (browser-bundle.ts) as workerd serve's one module
  // resolves it (statewalker/cellb.dev#557), and the `require()` of its node:module's
  // createRequire() (statewalker/cellb.dev#558): its own built-in modules (bundle-builtins.ts),
  // else this realm's.
  const own = globals as BundleGlobals & Record<string, unknown>;
  own.importFrom = bundleImportFrom(
    compatibilityFlagsOf(config),
    () => import(/* @vite-ignore */ url),
    realmBuiltinModule,
    () => own.bundleBuiltins,
  );
  const cloudflare = await realmCloudflareModules(scope);
  own.createRequire = workerdCreateRequire(
    compatibilityFlagsOf(config),
    realmRequireHost(own, (spec) => cloudflare[spec] ?? realmNodeNamespace(spec)),
  );
  return publishedMain(own, await import(/* @vite-ignore */ url));
}

/** `ns`, the project's main module, as `require()` finds it once evaluated (bundle-builtins.ts). */
function publishedMain<T>(globals: BundleGlobals, ns: T): T {
  globals.mainModule = { namespace: ns as object, evaluating: false };
  return ns;
}

/**
 * This realm's `cloudflare:` modules for a `require()` of a bundle that has none of its own: the
 * project's `cloudflare:workers` (as PROJECT_WORKERS_MODULE_SHIM reads it), cellb's others.
 */
async function realmCloudflareModules(scope: {
  env: unknown;
  exports: unknown;
  waitUntil: unknown;
}): Promise<Record<string, object>> {
  return {
    "cloudflare:workers": {
      ...workersModule,
      env: scope.env,
      exports: scope.exports,
      waitUntil: scope.waitUntil,
    },
    "cloudflare:email": await import("./cloudflare-email.js"),
    "cloudflare:sockets": await import("./cloudflare-sockets.js"),
    "cloudflare:workflows": await import("./cloudflare-workflows.js"),
  };
}

const IDENT = /^[A-Za-z_$][\w$]*$/;
const NODE_NAMESPACES = new WeakMap<object, object>();

/**
 * The namespace of this realm's polyfill of a `node:` module (`__cellsNodeModules`, which
 * nodejs_compat installs), as cellbHostModule's module of it exports it, for a `require()`.
 */
function realmNodeNamespace(spec: string): object {
  const m = (globalThis as unknown as Record<string, Record<string, unknown> | undefined>)
    .__cellsNodeModules?.[spec] as Record<string, unknown> | undefined;
  if (m === null || (typeof m !== "object" && typeof m !== "function"))
    throw new Error(`${spec} is not available in browsers`);
  let ns = NODE_NAMESPACES.get(m);
  if (!ns) {
    ns = { default: m.default ?? m };
    for (const k of Object.keys(m))
      if (k !== "default" && IDENT.test(k)) (ns as Record<string, unknown>)[k] = m[k];
    NODE_NAMESPACES.set(m, ns);
  }
  return ns;
}

/**
 * A built-in module a bundle has no instance of, for its `import()` left to run time: this
 * realm's (`cloudflare:workers` the project's own, as PROJECT_WORKERS_MODULE_SHIM reads it;
 * `node:*` the polyfills installed for nodejs_compat).
 */
async function realmBuiltinModule(spec: string): Promise<unknown> {
  if (spec === "cloudflare:email") return import("./cloudflare-email.js");
  if (spec === "cloudflare:sockets") return import("./cloudflare-sockets.js");
  if (spec === "cloudflare:workflows") return import("./cloudflare-workflows.js");
  if (spec === "cloudflare:workers") return importModuleSource(PROJECT_WORKERS_MODULE_SHIM);
  // Loaded after installNodeGlobals() only: the npm `util` polyfill reads `process`.
  const nodeModules = (globalThis as unknown as Record<string, Record<string, unknown> | undefined>)
    .__cellsNodeModules;
  const source =
    nodeModules?.[spec] !== undefined
      ? (await import("./host-modules.js")).cellbHostModule(spec)
      : undefined;
  if (source === undefined) throw new Error(`${spec} is not available in browsers`);
  return importModuleSource(source);
}

/**
 * A project's runtime in this worker: installs the Workers globals, imports the code and
 * builds its Worker Loader; `close()` also releases the node's bucket lease.
 */
export async function browserProjectRuntime(opts: BrowserProjectOptions) {
  const scope = workerScope(loadTimeEnv(opts.config, opts.ai));
  // Worker code's internet service: public addresses only unless the host opens more.
  const network = workerNetwork(opts.network);
  // With workerd's headers and responses (statewalker/cellb.dev#530), refused at global scope.
  const workerFetch = workersFetch(
    guardedFetch(hostFetch, network),
    redirectsOf(opts.config),
    scope,
  );
  // This realm runs the project's code: its listeners' exceptions are reported at its global.
  const dispatch = workerDispatch({
    policy: dispatchExceptionPolicyOf(opts.config),
    global: globalThis,
    name: opts.config.name ?? "worker",
  });
  setRealmWorkerDispatch(dispatch);
  const module = await importWorkerCode(
    opts.config,
    opts.code,
    scope,
    { network, fetch: workerFetch },
    dispatch,
  );
  // The microtasks the module queued run at its global scope too, before its scope is bound.
  await afterMicrotasks();
  const site = "site" in opts.code ? opts.code.site : undefined;
  // With an IndexedDB bucket, cells live in memory and in the bucket's logs (no OPFS pool).
  const openSql =
    opts.bucket && "ltx" in opts.bucket
      ? scopeOwnDatabases(
          await ltxOpener(
            opts.sqlite3,
            opts.bucket.ltx,
            opts.bucket.compactAfter,
            opts.bucket.files,
            opts.bucket.ltxStore,
          ),
          opts.ownDatabasesScope,
        )
      : // Cells' databases persist in the OPFS pool, a bucket or not (an `idb` bucket included):
        // a database lives on disk, not in memory, and a reload finds it there.
        // The pool's first size is sahpoolOpener's (16 slots): it grows as cells open, ahead of
        // need. Starting with 64 cost a fresh project ~130 ms of its ~0.6 s start in a tab, and
        // growing to 64 in the background then slowed its first requests as much (#468).
        await sahpoolOpener(opts.sqlite3 as never, {
          name: opts.pool,
          // Also without `isolateScript`: an earlier start with it may have left pools.
          isolatePools: `${opts.pool}-ISO`,
        }).catch((e) => {
          if (!(opts.bucket && "idb" in opts.bucket)) throw e;
          // No OPFS synchronous access here (outside a worker, say): in memory, restored from
          // the bucket on every open.
          console.warn(`cellb: no OPFS pool (${(e as Error)?.message ?? e}); cells run in memory`);
          return Object.assign(wasmMemoryOpener(opts.sqlite3 as never), {
            release() {},
            reserve: async (n: number) => n,
          });
        });
  // Cells moved here from another host (#199): into the pool before the runtime opens any.
  if (opts.importCells) {
    const into = (
      openSql as {
        importFiles?: (
          f: readonly [string, Uint8Array][],
          o?: { overwrite?: boolean },
        ) => Promise<string[]>;
      }
    ).importFiles;
    if (!into)
      throw new Error("importCells: the cells are not in an OPFS pool (a bucket holds them)");
    try {
      await into(opts.importCells.files, { overwrite: opts.importCells.overwrite });
    } catch (err) {
      openSql.release(); // the pool's files, for the next load
      throw err;
    }
  }
  const root = await navigator.storage.getDirectory();
  const files = new BrowserFilesApi({
    rootHandle: await root.getDirectoryHandle(opts.filesDir, { create: true }),
  });
  // An `ltx` directory is the cells' own storage (the VFS), not a fleet bucket.
  const store = opts.bucket && !("ltx" in opts.bucket) ? await bucketStore(opts.bucket) : undefined;
  const format = await browserFormatOf(opts, store, openSql);
  const shared =
    opts.bucket && store
      ? format === "workerd"
        ? workerdBucket(store, {
            node: opts.bucket.node,
            leaseTtlMs: opts.bucket.leaseTtlMs,
            scriptName: opts.config.name ?? "worker",
            // Beside the pool: which of its databases the bucket still vouches for.
            localCopies: "importFiles" in openSql ? await localCopiesOf(opts.pool) : undefined,
          })
        : celldBucket(store, { node: opts.bucket.node, leaseTtlMs: opts.bucket.leaseTtlMs })
      : undefined;
  // An LTX store's objects beside its cells: workerd's `bucket` services (KV's values over 64
  // KiB) are kept there, which every shard and tab over the store reads; the ones this runtime
  // kept in its own files move in first (statewalker/cellb.dev#541).
  const ltxObjects = (openSql as { objects?: ObjectStore }).objects;
  const servicesBucket = ltxObjects && { store: ltxObjects, prefix: "services/" };
  if (servicesBucket) await moveDiskBlobs(files, "/kv/blobs", servicesBucket, "kv", opts.log);
  // One Cache API cache for the project's shards and tabs (statewalker/cellb.dev#565).
  const cache = opts.cacheDir ? await sharedBrowserCache(root, opts.cacheDir, files) : undefined;
  const cluster =
    shared && "advertise" in shared && opts.bucket?.cluster
      ? browserClusterNode(shared as unknown as WorkerdCluster, {
          ...opts.bucket.cluster,
          scriptName: opts.config.name ?? "worker",
        })
      : undefined;
  // In a workerd cluster, the cluster's one cache, as workerd's in a cluster
  // (statewalker/cellb.dev#564): nothing kept across a reload.
  const clustered =
    cluster &&
    clusterCache(shared as unknown as ClusterCacheBucket, cluster.peers, {
      scriptName: opts.config.name ?? "worker",
      leaseTtlMs: opts.bucket?.leaseTtlMs,
    });
  const cacheService = clustered?.service ?? cache;
  const { runtime, unsupported, warnings } = createProjectRuntime(opts.config, module, {
    hibernateAfterMs: opts.hibernateAfterMs,
    closeGraceMs: opts.closeGraceMs,
    access: opts.access,
    log: opts.log,
    peers: cluster?.peers,
    format,
    bindings: await loadProjectBindings(opts.config),
    openSql,
    files,
    assetFiles: opts.assetFiles,
    loadModules: site ? siteModuleLoader(site) : browserModuleLoader(),
    isolatedModules: opts.isolateScript
      ? browserIsolatedLoader({
          isolateScript: opts.isolateScript,
          siteBaseUrl: site,
          // `-ISO-`: fragment ids are lowercase, so no other fragment's pool can share this
          // prefix and a removal deletes these exactly (statewalker/cellb.dev#251); pools of the
          // former `-iso-` name are still opened where they exist.
          storagePrefix: `${opts.pool}-ISO`,
          legacyStoragePrefix: `${opts.pool}-iso`,
          storage: () => shared, // facets of loaded code are logged like the root's own
        })
      : undefined,
    isolates: opts.isolates,
    storage: shared, // R2 objects in the fleet bucket too, as celld keeps them
    ...(servicesBucket && { servicesBucket }),
    ...(cacheService && { sharedServices: { cache: cacheService } }),
    route: opts.route,
    services: opts.services,
    serviceName: opts.serviceName,
    ai: opts.ai,
    browser: opts.browser,
    containers: opts.containers,
    workerFetch,
    dispatch,
  });
  scope.bind(runtime);
  const serving = cluster
    ? await cluster.serve(runtime, { services: clustered?.services })
    : undefined;
  return {
    runtime,
    unsupported,
    warnings,
    bucket: shared,
    /** The cells' databases in the OPFS pool (none with a bucket: there the bucket has them). */
    exportCells: async (): Promise<[string, Uint8Array][]> =>
      (openSql as { exportFiles?: () => [string, Uint8Array][] }).exportFiles?.() ?? [],
    close: async () => {
      // The cache stops serving its keys, and waits out the leases it granted on them.
      await clustered?.leave();
      await runtime.close();
      clustered?.close();
      serving?.close();
      await cluster?.close(); // its sessions and the relay's pipe
      openSql.release(); // the pool's files, for the next worker that opens it
    },
  };
}
