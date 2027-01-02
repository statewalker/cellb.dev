/**
 * `loadProject` on Node (`@statewalker/cellb/node`): one call that reads a project, built or
 * not, and runs it.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FilesApi } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { NodeFilesApi } from "@statewalker/webrun-files-node";
import { nodeSqliteOpener } from "../adapters/node-sqlite.js";
import {
  currentWorkerDispatch,
  workerDispatch,
  workerEventGlobals,
} from "../core/dispatch-exceptions.js";
import type { WorkerModule } from "../core/runtime.js";
import { setRealmCloudflare } from "../core/workerd-extensions.js";
import type { CellStorage } from "../ports.js";
import { workersFetch } from "../ws/workers-fetch.js";
import { PROJECT_WORKERS_MODULE_SHIM } from "./browser-modules.js";
import {
  BUILD_MANIFEST,
  BUILT_WORKER,
  type BuiltProject,
  filesApiReader,
  isFilesApi,
  type LoadedProject,
  type LoadProjectOptions,
  type ProjectReader,
  type ProjectSource,
  readBuildManifest,
  readBuiltProject,
  urlReader,
} from "./built-project.js";
import { type BundleGlobals, realmRequireHost } from "./bundle-builtins.js";
import { assertNotHandedOver } from "./cell-files.js";
import { REALM_NETWORK, REALM_SOCKET_FLAGS } from "./cloudflare-sockets.js";
import * as workersClasses from "./cloudflare-workers.js";
import { bundleImportFrom, importModuleSource } from "./dynamic-import.js";
import { importMetaShaper } from "./import-meta.js";
import { builtinNamespace } from "./node-builtin-namespace.js";
import { nodeWorkerFetch, nodeWorkerNetwork } from "./node-network.js";
import {
  loadNodeProject,
  nodeIsolatedLoader,
  nodeModuleLoader,
  writeStderr,
} from "./node-project.js";
import { warnThroughInspector } from "./node-runtime-warnings.js";
import { hiddenGlobalsOf, workerGlobalsFlagsOf } from "./worker-globals-flags.js";
import { afterMicrotasks, workerScope } from "./worker-scope.js";
import { WorkerdMessageChannel } from "./workerd-message-channel.js";
import { workerdCreateRequire } from "./workerd-require.js";
import * as workersGlobals from "./workers-globals-module.js";
import { beaconSender, navigatorGlobals } from "./workers-navigator.js";
import {
  cloudflareGlobalOf,
  compatibilityFlagsOf,
  createProjectRuntime,
  dispatchExceptionPolicyOf,
  enhancedErrorSerialization,
  handlesCrossRequestPromises,
  loadProjectBindings,
  loadTimeEnv,
  navigatorFlagsOf,
  type ProjectHost,
  populatesProcessEnv,
  processEnvOf,
  processVersionOf,
  redirectsOf,
  socketFlagsOf,
  webSocketFlagsOf,
} from "./wrangler.js";

export type NodeLoadProjectOptions = LoadProjectOptions<CellStorage> & {
  /**
   * Where a `nodejs_compat` project's text vars go. `"shared"` (the default): into the
   * process's real `process.env`, which Node shares with the Worker. `"own"`: into a `process`
   * of the project's own (the global and `node:process` in its bundle), so projects in one
   * process do not see each other's vars (the fragment host); `require("process")` too. Code that
   * reads `globalThis.process` explicitly sees the real one. Source folders only: a built folder
   * reads the globals.
   */
  processEnv?: "shared" | "own";
  /**
   * A folder that keeps the project's bundle between loads, for a source folder on disk: a large
   * Worker takes esbuild longer than all the rest of its start. The bundle there is taken if the
   * configuration, the modules it was made from and CellB are the same; else it is made again, and
   * kept if the folder can be written. `prepareProject(dir, { prepared })` makes it ahead. The
   * package.json, tsconfig.json and lock files in the folders above `main` are compared too, so an
   * upgraded package is noticed; a package linked by hand is not. One folder per project; its code
   * runs as this process, so nobody else may write to it.
   */
  prepared?: string;
};

/**
 * Loads a project and runs it in this process.
 *
 * `source`: a folder with `wrangler.json(c)` (its `main` bundled with esbuild, as
 * `loadNodeProject` does), a folder written by `cellb build` (its `worker.js` imported as built),
 * an `http(s):` URL of a built folder, or a FilesApi holding either kind of folder.
 *
 * `options.data`: a directory for the cells' SQLite files and the project's files
 * (`<data>/files`); without it, both are in memory.
 */
export async function loadProject(
  source: ProjectSource,
  options: NodeLoadProjectOptions = {},
): Promise<LoadedProject> {
  const host = nodeHost(options);
  const close = async (runtime: { close(): Promise<void> }, cleanup?: () => void) => {
    await runtime.close();
    cleanup?.();
  };
  // A folder on disk: read where it lies.
  const dir = localDir(source);
  if (dir !== undefined) {
    const reader = fsReader(dir);
    const manifest = await readBuildManifest(reader);
    if (manifest) return runBuilt(await readBuiltProject(reader, manifest), host);
    const { runtime, unsupported, warnings, config } = await loadNodeProject(dir, {
      ...host,
      ...(options.prepared ? { prepared: resolve(options.prepared) } : {}),
    });
    return {
      config,
      runtime,
      unsupported,
      warnings,
      fetch: (req) => runtime.fetch(req),
      close: () => close(runtime),
    };
  }
  // A FilesApi: a built folder is read from it; a source folder is copied out for esbuild.
  if (isFilesApi(source)) {
    const reader = filesApiReader(source);
    const manifest = await readBuildManifest(reader);
    if (manifest) return runBuilt(await readBuiltProject(reader, manifest), host);
    const tmp = await copyOut(source);
    try {
      const { runtime, unsupported, warnings, config } = await loadNodeProject(tmp, host);
      return {
        config,
        runtime,
        unsupported,
        warnings,
        fetch: (req) => runtime.fetch(req),
        close: () => close(runtime, () => rmSync(tmp, { recursive: true, force: true })),
      };
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      throw err;
    }
  }
  // A URL of a built folder.
  const url = folderUrl(source);
  const reader = urlReader(url);
  const manifest = await readBuildManifest(reader);
  if (!manifest)
    throw new Error(`${url} has no ${BUILD_MANIFEST}: load a folder written by \`cellb build\``);
  return runBuilt(await readBuiltProject(reader, manifest), host);
}

/**
 * R2's store, which CellB kept in the project's files (`<data>/files/r2/`), moves to where
 * `workerd serve` keeps it, `<data>/r2/` (statewalker/cellb.dev#274): at once while there is no
 * store there yet (a store holding no file counts as none), `files/` removed once empty. A data
 * directory holding both is left as it is, and `<data>/r2/` is the store.
 */
function moveR2Store(data: string): void {
  const from = join(data, "files", "r2");
  const to = join(data, "r2");
  if (!existsSync(from)) return;
  const holdsFiles = (dir: string): boolean =>
    readdirSync(dir, { withFileTypes: true }).some(
      (e) => !e.isDirectory() || holdsFiles(join(dir, e.name)),
    );
  if (existsSync(to)) {
    if (holdsFiles(to)) return;
    rmSync(to, { recursive: true, force: true });
  }
  renameSync(from, to);
  if (!readdirSync(join(data, "files")).length) rmdirSync(join(data, "files"));
}

/** What `options` become on Node: SQLite files and a FilesApi under `data`, or memory. */
function nodeHost(
  options: NodeLoadProjectOptions,
): Omit<ProjectHost, "loadModules"> & { processEnv?: "shared" | "own"; dataDir?: string } {
  let files: FilesApi;
  // workerd's services keep their files (KV's blobs) in the data directory itself, where
  // `workerd serve --data-dir` keeps them.
  let stateFiles: FilesApi | undefined;
  let formatChosen: ((format: "celld" | "workerd") => void) | undefined;
  if (options.data) {
    const data = resolve(options.data);
    // Handed over to another host (#199): its objects are written there now.
    assertNotHandedOver(data);
    moveR2Store(data);
    // Laid out once the format is chosen (by the data the directory holds when no format is
    // named: nothing of either format is made before).
    formatChosen = (format) => {
      if (format === "workerd") {
        // As workerd serve's state directory (statewalker/cellb.dev#274): `cache/` is there from
        // the start (the Cache API's), and CellB's `files/` only once something is kept in it.
        mkdirSync(join(data, "cache"), { recursive: true });
      } else mkdirSync(join(data, "files"), { recursive: true });
    };
    files = new NodeFilesApi({ rootDir: join(data, "files") });
    stateFiles = new NodeFilesApi({ rootDir: data });
  } else files = new MemFilesApi();
  return {
    // A storage that logs pages (a celld bucket: every commit as LTX) gets them from the WAL
    // (O(changed pages)) instead of an image of the whole database diffed per commit.
    openSql: nodeSqliteOpener(options.data ? resolve(options.data) : undefined, {
      pageCapture: !!options.bucket?.durability?.capturePages,
    }),
    files,
    ...(stateFiles ? { stateFiles } : {}),
    storage: options.bucket,
    format: options.format,
    ...(formatChosen ? { formatChosen } : {}),
    ai: options.ai,
    browser: options.browser,
    containers: options.containers,
    services: options.services,
    serviceName: options.serviceName,
    processEnv: options.processEnv,
    hibernateAfterMs: options.hibernateAfterMs,
    ...(options.log ? { log: options.log } : {}),
    closeGraceMs: options.closeGraceMs,
    network: options.network,
    access: options.access,
    workerFetch: nodeWorkerFetch(options.network),
    // Facets of loaded code (in their isolates) keep their files here too (#438).
    ...(options.data ? { dataDir: resolve(options.data) } : {}),
  };
}

/**
 * Runs a built project on Node: `worker.js` was bundled for a browser realm, so it reads the
 * Workers globals and `cloudflare:workers` from the globals this sets, as in a browser worker.
 * (One such project per process: the globals are the process's.)
 */
async function runBuilt(
  built: BuiltProject,
  hostOptions: Omit<ProjectHost, "loadModules"> & { dataDir?: string },
): Promise<LoadedProject> {
  const { dataDir, ...host } = hostOptions;
  const { config } = built;
  const scope = workerScope(loadTimeEnv(config, host.ai));
  const g = globalThis as Record<string, unknown>;
  g.__cellsWorkersModule = workersClasses;
  g.__cellsProjectScope = scope;
  (globalThis as Record<symbol, unknown>)[REALM_NETWORK] = nodeWorkerNetwork(host.network); // connect()
  (globalThis as Record<symbol, unknown>)[REALM_SOCKET_FLAGS] = socketFlagsOf(config);
  const fetch = workersFetch(
    host.workerFetch ?? nodeWorkerFetch(host.network),
    redirectsOf(config),
    scope, // refused at global scope
  );
  // workerd's Response, reading the project's flags: bodies (iterables), status texts
  // (`pedantic_wpt`).
  const Response = workersGlobals.responseClassOf(
    redirectsOf(config),
    webSocketFlagsOf(config).pedanticWpt,
  );
  // workerd's warnings about the Worker's code go to the process's inspector (#601).
  warnThroughInspector();
  // The project's listeners' exceptions (spec_compliant_dispatch_exceptions): the Worker's whose
  // event runs now, else this project's (its module's top level).
  const dispatch = workerDispatch({
    policy: dispatchExceptionPolicyOf(config),
    name: config.name ?? "worker",
    // Its code's `globalThis`, whose `on<type>` properties its global scope's dispatches call
    // (statewalker/cellb.dev#598).
    handlers: globalThis,
  });
  g.__cellsGlobals = {
    ...workersGlobals,
    ...workerEventGlobals(() => currentWorkerDispatch() ?? dispatch, {
      MessageChannel: WorkerdMessageChannel,
    }),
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
      nodeWorkerNetwork(host.network),
      webSocketFlagsOf(config).pedanticWpt,
      webSocketFlagsOf(config).standardBinaryType,
    ),
    fetch,
    // Worker code's `Promise.withResolvers` (scheduler.ts's TIMERS_MODULE_SOURCE): the realm's own
    // without handle_cross_request_promise_resolution.
    gatedWithResolvers: handlesCrossRequestPromises(config)
      ? workersGlobals.gatedWithResolvers
      : undefined,
    // workerd's navigator (workers-navigator.ts), whose beacons go through that fetch.
    ...navigatorGlobals(navigatorFlagsOf(config), beaconSender(fetch, scope.waitUntil)),
    // The project's own `Cloudflare`, and its bundle's `import.meta`, for its compiled flags.
    Cloudflare: cloudflareGlobalOf(compatibilityFlagsOf(config)),
    importMeta: importMetaShaper(compatibilityFlagsOf(config)),
  };
  setRealmCloudflare((g.__cellsGlobals as { Cloudflare: object }).Cloudflare);
  // The Node.js version the bundle's own `process` (node-compat/process.ts) reports when
  // evaluated: workerd's for the project's flags.
  g.__cellsProcessVersion = processVersionOf(config);
  if (populatesProcessEnv(config)) {
    const env = processEnvOf(config);
    g.__cellsProcessEnv = env;
    for (const [k, v] of Object.entries(env)) process.env[k] ??= v;
  }
  let module: WorkerModule = { default: {} } as WorkerModule;
  if (built.code !== null) {
    const tmp = mkdtempSync(join(tmpdir(), "cellb-built-"));
    const file = join(tmp, BUILT_WORKER.replace(/\.js$/, ".mjs"));
    writeFileSync(file, built.code);
    const url = pathToFileURL(file).href;
    // An `import()` the bundle leaves to run time (browser-bundle.ts) as workerd serve's one
    // module resolves it (statewalker/cellb.dev#557): the bundle itself (imported again from
    // Node's module map, the file gone), else Node's modules and the runtime's; and the
    // `require()` of its node:module's createRequire() (statewalker/cellb.dev#558), the same.
    const globals = g.__cellsGlobals as BundleGlobals & Record<string, unknown>;
    globals.importFrom = bundleImportFrom(
      compatibilityFlagsOf(config),
      () => import(/* @vite-ignore */ url),
      nodeBuiltinModule,
      () => globals.bundleBuiltins,
    );
    const cloudflare: Record<string, object> = {
      "cloudflare:workers": {
        ...workersClasses,
        env: scope.env,
        exports: scope.exports,
        waitUntil: scope.waitUntil,
      },
      "cloudflare:email": await import("./cloudflare-email.js"),
      "cloudflare:sockets": await import("./cloudflare-sockets.js"),
      "cloudflare:workflows": await import("./cloudflare-workflows.js"),
    };
    globals.createRequire = workerdCreateRequire(
      compatibilityFlagsOf(config),
      realmRequireHost(globals, (spec) => cloudflare[spec] ?? builtinNamespace(spec)),
    );
    try {
      module = (await import(/* @vite-ignore */ url)) as WorkerModule;
      globals.mainModule = { namespace: module, evaluating: false };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    // The microtasks the module queued run at its global scope too, before its scope is bound.
    await afterMicrotasks();
  }
  const project = createProjectRuntime(config, module, {
    bindings: await loadProjectBindings(config),
    loadModules: nodeModuleLoader,
    isolatedModules: nodeIsolatedLoader(() => host.storage, dataDir),
    assetFiles: built.assets,
    // The host's diagnostics go to stderr, as workerd serve prints them (not the console a
    // Worker's logs go through).
    log: writeStderr,
    ...host,
    dispatch,
  });
  scope.bind(project.runtime);
  const { runtime, unsupported, warnings } = project;
  return {
    config,
    runtime,
    unsupported,
    warnings,
    fetch: (req) => runtime.fetch(req),
    close: () => runtime.close(),
  };
}

/** The folder a source names on this machine: a path or a `file:` URL. */
/** The local folder a source names (a path, a `file:` URL or URL), or undefined (a URL, a FilesApi). */
export function localDir(source: ProjectSource): string | undefined {
  if (typeof source === "string") {
    if (/^https?:\/\//i.test(source)) return undefined;
    return resolve(source.startsWith("file:") ? fileURLToPath(source) : source);
  }
  if (source instanceof URL && source.protocol === "file:") return fileURLToPath(source);
  return undefined;
}

function folderUrl(source: ProjectSource): URL {
  const url = new URL(String(source));
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

function fsReader(dir: string): ProjectReader {
  return {
    async bytes(path) {
      const full = join(dir, path);
      return existsSync(full) ? new Uint8Array(readFileSync(full)) : undefined;
    },
    async modified(path) {
      const full = join(dir, path);
      return existsSync(full) ? statSync(full, { bigint: true }).mtimeNs : undefined;
    },
  };
}

/** A built-in module a built bundle has no instance of: Node's, and the runtime's own. */
async function nodeBuiltinModule(spec: string): Promise<unknown> {
  if (spec === "cloudflare:email") return import("./cloudflare-email.js");
  if (spec === "cloudflare:sockets") return import("./cloudflare-sockets.js");
  if (spec === "cloudflare:workflows") return import("./cloudflare-workflows.js");
  if (spec === "cloudflare:workers") return importModuleSource(PROJECT_WORKERS_MODULE_SHIM);
  return import(/* @vite-ignore */ spec);
}

/** Copies a FilesApi's files into a temporary folder (esbuild bundles from disk). */
async function copyOut(files: FilesApi): Promise<string> {
  const tmp = mkdtempSync(join(tmpdir(), "cellb-project-"));
  const reader = filesApiReader(files);
  for (const path of (await reader.list?.("/")) ?? []) {
    const out = join(tmp, path);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, (await reader.bytes(path)) as Uint8Array);
  }
  return tmp;
}
