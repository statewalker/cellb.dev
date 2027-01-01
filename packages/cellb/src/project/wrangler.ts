import type { FilesApi } from "@statewalker/webrun-files";
import type { AssetFiles, AssetsConfig } from "../bindings/assets.js";
import { type BrowserRunOptions, browserRun } from "../bindings/browser-run.js";
import { setCacheService } from "../bindings/cache.js";
import { CacheDirectory } from "../bindings/cache-directory.js";
import { type ImageCodec, imagesBinding } from "../bindings/images.js";
import type { LoadedLimits, ModuleLoader } from "../bindings/worker-loader.js";
import type { CelldCellsEnv, QueueConsumerConfig } from "../bindings/workerd-services.js";
import { type WorkersAiOptions, workersAi } from "../bindings/workers-ai.js";
import type { ContainerEngine, ContainerSpec } from "../container.js";
import { type AccessConfig, type AccessOptions, withAccess } from "../core/access.js";
import { workerDispatch } from "../core/dispatch-exceptions.js";
import { asExecutionContext } from "../core/durable-object.js";
import { defaultHandler, entrypointStub } from "../core/handles.js";
import { idFromName, namespaceKey } from "../core/id.js";
import { checkMemoryMb } from "../core/memory-limit.js";
import {
  guardedFetch,
  hostFetch,
  NETWORK_OPTIONS,
  type NetworkOptions,
  workerNetwork,
} from "../core/network.js";
import type { StorageFormat } from "../core/object-tables.js";
import {
  type CellRuntime,
  type CellRuntimeOptions,
  createCellRuntime,
  type WorkerModule,
} from "../core/runtime.js";
import { chooseStorageFormat } from "../core/storage-format.js";
import { cloudflareGlobal } from "../core/workerd-extensions.js";
import { workerdStateStorage } from "../core/workerd-state.js";
import { type FormerKey, type ServicesBucket, systemClock } from "../ports.js";
import { type RedirectPolicy, sentResponse, workersFetch } from "../ws/workers-fetch.js";
import { applyClassMigrations, workerdClassMigrations } from "./class-migrations.js";
import {
  bindsAsyncLocalStorageSnapshot,
  dispatchExceptionPolicyOf,
  enhancedErrorSerialization,
  requestPolicyOf,
} from "./compat-flags.js";
import {
  alwaysOnFlagsOffByDate,
  compatibilityDateRefusals,
  compatibilityFlagsObject,
  compileCompatibilityFlags,
  contradictoryCompatibilityFlags,
  redundantCompatibilityFlags,
  redundantFlagWarning,
} from "./compatibility-flags.js";
import {
  BINDING_KINDS,
  type BindingKind,
  bindingSupport,
  KNOWN_COMPATIBILITY_FLAGS,
} from "./host-support.js";
import type { ModuleRule } from "./module-rules.js";
import {
  registerProjectEntrypoints,
  type ServiceResolver,
  serviceBinding,
  storedStubOrigins,
} from "./service-bindings.js";
import type { SharedServices } from "./shared-services.js";

// Read here as for loaded code (compat-flags.ts).
export {
  bindsAsyncLocalStorageSnapshot,
  cacheOptionEnabled,
  dispatchExceptionPolicyOf,
  enhancedErrorSerialization,
  NODE_COMPAT_GLOBALS,
  nodeCompatGlobals,
  nodeCompatModules,
  nodeModulesOf,
  processVersionOf,
  requestPolicyOf,
} from "./compat-flags.js";

/** The subset of wrangler.json(c) that celld deploys (and cellb reads). */
export interface WranglerConfig {
  name?: string;
  main?: string;
  compatibility_date?: string;
  compatibility_flags?: string[];
  vars?: Record<string, unknown>;
  durable_objects?: { bindings?: { name: string; class_name: string; script_name?: string }[] };
  /** The Worker's version: a new id each time the project is loaded (a new deploy). */
  version_metadata?: { binding: string };
  migrations?: {
    tag: string;
    new_sqlite_classes?: string[];
    new_classes?: string[];
    renamed_classes?: { from: string; to: string }[];
    deleted_classes?: string[];
  }[];
  kv_namespaces?: { binding: string; id?: string }[];
  d1_databases?: {
    binding: string;
    database_name?: string;
    database_id?: string;
    preview_database_id?: string;
  }[];
  r2_buckets?: { binding: string; bucket_name: string }[];
  queues?: {
    producers?: { binding: string; queue: string; delivery_delay?: number }[];
    consumers?: QueueConsumerConfig[];
  };
  workflows?: WorkflowConfig[];
  triggers?: { crons?: string[] };
  assets?: AssetsConfig;
  services?: { binding: string; service: string; entrypoint?: string; props?: unknown }[];
  /**
   * `limits.memory_mb`: the most memory of each Worker the binding loads, in MiB (workerd's
   * `workerLoader.limits.memoryMb`); 0, no limit.
   */
  worker_loaders?: { binding: string; limits?: { memory_mb?: number } }[];
  /** The identity `wrangler dev` invents for `ctx.access`; here, with the host's `access: "dev"`. */
  access?: AccessConfig;
  /** Workers AI: served by the host's OpenAI-compatible endpoint (`ProjectHost.ai`), if any. */
  ai?: { binding: string };
  /** Browser Run: served on the host's CDP browser endpoint (`ProjectHost.browser`), if any. */
  browser?: { binding: string };
  /** Cloudflare Images (`env.IMAGES`): Astro's Cloudflare adapter declares it by default. */
  images?: { binding: string };
  /** Module rules: how imports of non-JS files load (`CompiledWasm`, `Data`, `Text`). */
  rules?: ModuleRule[];
  /**
   * Load `main` and the modules of its folder one by one instead of bundling them, as `workerd
   * serve` does (node-unbundled.ts): each module then has its own `import.meta`.
   */
  no_bundle?: boolean;
  /**
   * `false`: bundling for a browser adds no `__name()` calls, which a function whose source the
   * Worker sends to a page would call there (default `true`, as wrangler's).
   */
  keep_names?: boolean;
  /**
   * Containers: celld runs them with Docker or Podman; cellb with the host's container engine
   * (`ProjectHost.containers`) and the image of `cellb.containers[class_name]`.
   */
  containers?: {
    class_name: string;
    image?: string;
    instance_type?: string;
    max_instances?: number;
  }[];
  /** cellb's own key (celld and wrangler do not read it). */
  cellb?: { containers?: Record<string, CellbContainerImage> };
}

/**
 * The image of a container class for cellb's engines (`cellb.containers.<class>`), in place of the
 * Docker image celld builds: WASIX packages, files written under /workspace (a value that starts
 * with "./" or "../" is a file of the project, read when the project is loaded or built), the
 * entrypoint and its environment.
 */
export interface CellbContainerImage {
  /**
   * The commit id of an app image to start from (ContainerSpec's `image`): its files are mounted
   * read-only and its config gives the command, environment, working directory and packages,
   * which the keys below extend or override.
   */
  image?: string;
  /** WASIX packages (with `image`: added to the image's) */
  packages?: string[];
  files?: Record<string, string>;
  entrypoint?: string[];
  /** The working directory of the entrypoint and of exec() (Docker's WORKDIR). */
  workdir?: string;
  env?: Record<string, string>;
}

const isFileReference = (v: unknown): v is string =>
  typeof v === "string" && (v.startsWith("./") || v.startsWith("../"));

/**
 * A file reference as a path relative to the project's root (`./app/server.py` → `app/server.py`).
 * A reference that leaves the project is refused: its content would go into a built
 * `wrangler.json`, and a browser load could not read it the same way.
 */
export function containerFilePath(ref: string): string {
  const parts: string[] = [];
  for (const part of ref.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!parts.length)
        throw new Error(
          `cellb.containers: ${ref} is outside the project (a file reference stays in it)`,
        );
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/");
}

/** The text of a referenced file: files in the manifest are UTF-8 text (binary ones are refused). */
export function containerFileText(ref: string, bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`cellb.containers: ${ref} is not UTF-8 text (files in the manifest are text)`);
  }
}

/**
 * The config with its container images' file references read: `read(path)` gets the path
 * relative to the project's root (see containerFilePath). Synchronous when `read` is.
 */
export function readContainerFiles(
  config: WranglerConfig,
  read: (path: string) => string,
): WranglerConfig;
export function readContainerFiles(
  config: WranglerConfig,
  read: (path: string) => Promise<string>,
): Promise<WranglerConfig>;
export function readContainerFiles(
  config: WranglerConfig,
  read: (path: string) => string | Promise<string>,
): WranglerConfig | Promise<WranglerConfig> {
  const images = config.cellb?.containers;
  if (!images) return config;
  const refs: [string, string, string][] = [];
  for (const [cls, image] of Object.entries(images))
    for (const [name, value] of Object.entries(image.files ?? {}))
      if (isFileReference(value)) refs.push([cls, name, value]);
  if (!refs.length) return config;
  const values = refs.map(([, , ref]) => read(containerFilePath(ref)));
  const assemble = (contents: string[]): WranglerConfig => {
    const out: Record<string, CellbContainerImage> = {};
    for (const [cls, image] of Object.entries(images))
      out[cls] = { ...image, files: { ...image.files } };
    refs.forEach(([cls, name], i) => {
      (out[cls].files as Record<string, string>)[name] = contents[i];
    });
    return { ...config, cellb: { ...config.cellb, containers: out } };
  };
  return values.some((v) => v instanceof Promise)
    ? Promise.all(values).then(assemble)
    : assemble(values as string[]);
}

/** wrangler `workflows` entries. */
export interface WorkflowConfig {
  binding: string;
  name: string;
  class_name: string;
}

/** Runs the Worker's `queue(batch, env, ctx)` handler for a batch workerd's queue service delivers. */
interface QueueDispatcher {
  deliver(batch: unknown): Promise<void>;
}

export interface ProjectHost
  extends Pick<
    CellRuntimeOptions,
    | "openSql"
    | "storage"
    | "clock"
    | "peers"
    | "route"
    | "format"
    | "wakePollMs"
    | "seedCell"
    | "telemetry"
    | "hibernateAfterMs"
    | "closeGraceMs"
    | "dispatch"
  > {
  /** Files of `assets.directory` (path "/a/b.html" → bytes), loaded by the host. */
  assetFiles?: AssetFiles;
  /**
   * The host's own log, where `workerd serve` prints its diagnostics about the config (its
   * stderr: a flag the date turns on anyway, the assets service's warnings about `_redirects`
   * and `_headers`), never the Worker's console or its Tail Workers. Default: `console.warn`.
   */
  log?: (message: string) => void;
  /**
   * Told the storage format once it is chosen (`format`, else the storage's, else the one the
   * data `openSql` holds is in, else the default), before any binding or object opens: a host
   * that lays its directory out by format (Node's data directory) does it then.
   */
  formatChosen?(format: StorageFormat): void;
  /** Runs each loaded Worker in its own realm (celld isolates); classes still use `loadModules`. */
  isolatedModules?: ModuleLoader;
  /** With `isolatedModules`: whether the Worker loaded under `id` gets a realm of its own; one that
   * does not is loaded into this realm, its classes too (#700). Default: every one does. */
  isolates?(id: string): boolean;
  /** Compiles code given to a Worker Loader binding (esbuild on Node, webrun-modules in browsers). */
  loadModules?: ModuleLoader;
  /**
   * The project's own files (the large KV values an older CellB kept in `kv-blobs/` until they
   * move into workerd's KV service, the Cache API's entries in celld's layout): OPFS in a browser,
   * a directory or S3 on a server.
   */
  files: FilesApi;
  /**
   * The state directory as `workerd serve`'s `--data-dir` holds it, for the files of workerd's
   * services (KV's large values in `kv/blobs/`): the data directory on Node; `files` by default.
   */
  stateFiles?: FilesApi;
  /**
   * R2's engine and the Cache API's service, kept by another thread that runs the project too
   * (`startProjectShards`' main thread), as a multithreaded workerd keeps its local `bucket` and
   * cache services on its coordinator thread: every thread then reads what any one stored.
   */
  sharedServices?: SharedServices;
  /**
   * Where workerd's `bucket` services keep their objects when the cells' storage is no bucket
   * but is shared all the same: a browser's LTX store, which every shard and tab over it reads
   * (KV's values over 64 KiB below `<prefix>kv/`). The storage's own `services` come first.
   */
  servicesBucket?: ServicesBucket;
  /** The OpenAI-compatible endpoint behind the `ai` binding; without it the binding is unsupported. */
  ai?: WorkersAiOptions;
  /** The CDP browser endpoint behind the `browser` binding (Kitesurf); without it the binding is unsupported. */
  browser?: BrowserRunOptions;
  /**
   * Transforms of the `images` binding; by default `OffscreenCanvas` where there is one, else
   * sharp (Node, an optional peer dependency).
   */
  images?: ImageCodec;
  /** The binding implementations the config needs: `await loadProjectBindings(config)`. */
  bindings?: ProjectBindings;
  /** Runs the project's `containers` (images from its `cellb.containers` key); without it they are reported. */
  containers?: ContainerEngine;
  /**
   * Where the projects that `services` to other scripts name run (a fragment host's projects,
   * #192), asked per call; without it such bindings are reported.
   */
  services?: ServiceResolver;
  /**
   * The name other projects reach this one by (a fragment's id): their Durable Objects store its
   * stubs under it (#651). Default: the configuration's `name`.
   */
  serviceName?: string;
  /**
   * Worker code's global `fetch` (the internet service, core/network.ts), built by the host:
   * loaded Workers whose `globalOutbound` is not set reach the internet through it, as a Worker
   * Loader's code shares workerd's internet service. Default: the realm's `fetch`, public
   * addresses only.
   */
  workerFetch?: typeof fetch;
  /**
   * The addresses Worker code may reach (core/network.ts): what a host that bundles the code
   * itself (Node) gives its `fetch` and `WebSocket`. Default: public addresses only.
   */
  network?: NetworkOptions;
  /** Cloudflare Access in front of the host, or `"dev"` (core/access.ts). */
  access?: AccessOptions;
}

/**
 * The implementations of the bindings a project declares, loaded on demand: a project with
 * Durable Objects only loads none of them (workerd's D1, workerd's KV and queue services,
 * workerd's Workflows engine, R2, assets, cron and Worker Loaders), and a browser bundle keeps
 * them in chunks of their own.
 */
export interface ProjectBindings {
  kv?: typeof import("../bindings/workerd-services.js");
  d1?: typeof import("../bindings/d1.js");
  queues?: typeof import("../bindings/workerd-services.js");
  workflows?: typeof import("../bindings/workflows.js");
  r2?: typeof import("../bindings/r2.js");
  r2Celld?: typeof import("../bindings/r2-celld.js");
  r2Workerd?: typeof import("../bindings/r2-workerd.js");
  r2Cluster?: typeof import("../bindings/r2-cluster.js");
  cron?: typeof import("../bindings/cron.js");
  assets?: typeof import("../bindings/assets.js");
  workerLoader?: typeof import("../bindings/worker-loader.js");
}

/** Loads the binding implementations `config` declares, for `createProjectRuntime`'s host. */
export async function loadProjectBindings(config: WranglerConfig): Promise<ProjectBindings> {
  const when = <T>(cond: unknown, load: () => Promise<T>) =>
    cond ? load() : Promise.resolve(undefined);
  const [kv, d1, queues, workflows, r2, r2Celld, r2Workerd, r2Cluster, cron, assets, workerLoader] =
    await Promise.all([
      when(config.kv_namespaces?.length, () => import("../bindings/workerd-services.js")),
      when(config.d1_databases?.length, () => import("../bindings/d1.js")),
      when(
        config.queues?.producers?.length || config.queues?.consumers?.length,
        () => import("../bindings/workerd-services.js"),
      ),
      when(config.workflows?.length, () => import("../bindings/workflows.js")),
      when(config.r2_buckets?.length, () => import("../bindings/r2.js")),
      when(config.r2_buckets?.length, () => import("../bindings/r2-celld.js")),
      when(config.r2_buckets?.length, () => import("../bindings/r2-workerd.js")),
      when(config.r2_buckets?.length, () => import("../bindings/r2-cluster.js")),
      when(config.triggers?.crons?.length, () => import("../bindings/cron.js")),
      when(config.assets, () => import("../bindings/assets.js")),
      when(config.worker_loaders?.length, () => import("../bindings/worker-loader.js")),
    ]);
  return {
    kv,
    d1,
    queues,
    workflows,
    r2,
    r2Celld,
    r2Workerd,
    r2Cluster,
    cron,
    assets,
    workerLoader,
  };
}

/** The loaded implementation of a binding the config declares, or an error saying how to load it. */
function binding<K extends keyof ProjectBindings>(
  host: ProjectHost,
  key: K,
  what: string,
): NonNullable<ProjectBindings[K]> {
  const m = host.bindings?.[key];
  if (!m)
    throw new Error(
      `${what}: the host has no implementation loaded; pass \`bindings: await loadProjectBindings(config)\``,
    );
  return m as NonNullable<ProjectBindings[K]>;
}

export interface ProjectRuntime {
  runtime: CellRuntime;
  /** Configuration entries cellb does not support yet (reported, not silently ignored). */
  unsupported: string[];
  /**
   * What CellB runs differently from workerd for this project, though it runs it, as workerd
   * serve prints its warnings at startup: each flag CellB always behaves as on that the
   * project's date leaves off (`compatibility_date: <flag> is off until <date>, but CellB
   * behaves as with it on`). Hosts log them; unlike `unsupported`, nothing is missing.
   */
  warnings: string[];
}

/**
 * What `env` of `cloudflare:workers` holds while the Worker's module is evaluated, before the
 * runtime exists: the vars, and the bindings that need no runtime (`ai`; Flue's entry reads
 * `env.AI` at load).
 */
export function loadTimeEnv(
  config: WranglerConfig,
  ai?: WorkersAiOptions,
): Record<string, unknown> {
  const env: Record<string, unknown> = { ...config.vars };
  if (config.ai && ai) env[config.ai.binding] = workersAi(ai);
  return env;
}

// Internal bindings carrying the runtime-supplied objects behind KV and D1.
const KV_OBJECTS = "__CELLS_KV_OBJECTS";
const D1_OBJECTS = "__CELLS_D1_OBJECTS";
/** In workerd's format: the objects D1 databases were kept in before (bindings/d1.ts `moveIn`). */
const D1_LEGACY_OBJECTS = "__CELLS_D1_LEGACY_OBJECTS";
/**
 * Where workerd's D1 objects are kept in workerd's format: where workerd serve keeps them
 * (`<data>/d1/D1Database/<id>.sqlite`, uniqueKey `D1Database`), apart from the objects CellB kept
 * them in before (`__D1Database`, celld's key `cells:v1:d1:__D1Database`, moved in by d1.ts
 * `moveIn`). Their files under the storage name of CellB 0.x's first workerd D1
 * (`__D1Database_workerd`) move in on first open.
 */
const D1_WORKERD_STATE = {
  dir: "d1/D1Database",
  uniqueKey: "D1Database",
  formerStorages: ["__D1Database_workerd"],
};
const QUEUE_OBJECTS = "__CELLS_QUEUE_OBJECTS";
/**
 * On a bucket: the cells an older CellB kept KV namespaces and queues in, in celld's layout
 * (`__KvNamespace`, `__Queue`, celld's fleet-wide namespace keys), opened through the runtime to
 * move their data into workerd's services (bindings/celld-migration.ts).
 */
const CELLD_KV_OBJECTS = "__CELLS_CELLD_KV_OBJECTS";
const CELLD_QUEUE_OBJECTS = "__CELLS_CELLD_QUEUE_OBJECTS";
/**
 * On a workerd cluster's bucket: the cells that move the R2 objects an older CellB kept in
 * celld's layout into workerd's, one per R2 bucket (bindings/r2-cluster.ts).
 */
const CELLD_R2_OBJECTS = "__CELLS_CELLD_R2_OBJECTS";
/** The binding of workerd's cron service's `Schedule` objects (the service's, not the Worker's). */
const CRON_OBJECTS = "__CELLS_CRON_OBJECTS";
/** The state CellB's celld-format scheduler kept: the last occurrence each expression fired. */
const LEGACY_CRON = "__cellb/cron";
/** Prefix of the bindings of a Workflow's instances (the engine's, removed from the Worker's env). */
const WORKFLOW_OBJECTS = "__CELLS_WORKFLOW_OBJECTS:";
/**
 * workerd's `version_metadata` binding: each load of a project is a deploy of its own, with a new
 * version id and the time it was loaded; CellB has no version tags.
 */
function versionMetadata(): { id: string; tag: string; timestamp: string } {
  return { id: crypto.randomUUID(), tag: "", timestamp: new Date().toISOString() };
}

/** Prefix of the bindings of migrated classes reached only through ctx.exports. */
const EXPORTS_OBJECTS = "__CELLS_EXPORTS_";

/**
 * Builds a runtime from a wrangler config and the Worker's module namespace — the same
 * inputs celld deploys. Hosts differ only in `host` (storage) and in how they load `main`.
 */
/**
 * Whether a config key holds a binding: wrangler's normalized config (which the Vite plugin and
 * Astro's adapter write out) gives unused kinds an empty array or object.
 */
const configured = (v: unknown) =>
  v != null &&
  !(Array.isArray(v) && v.length === 0) &&
  !(typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0);

/** Builds a project's runtime from its wrangler config and Worker module on the given host. */
export function createProjectRuntime(
  config: WranglerConfig,
  module: WorkerModule,
  host: ProjectHost,
): ProjectRuntime {
  // The storage format the runtime keeps its objects in (core/storage-format.ts; core/runtime.ts
  // decides it the same way): the host's, else its storage's, else the one of the data its store
  // holds already (celld's is deprecated: kept, with a warning), else the default
  // (`CELLB_STORAGE_FORMAT`, else workerd's). Every binding follows it, so a format named by the
  // storage, the data or the environment alone lays data out as one named by the host.
  const format = chooseStorageFormat(
    host.format ?? host.storage?.format,
    () => host.openSql.storedData?.(config.name ?? "worker"),
    host.log,
  );
  host.formatChosen?.(format);
  const workerdFormat = format === "workerd";
  // workerd serve's names of D1 databases without an id (statewalker/cellb.dev#516), and the
  // names CellB gave them before, to find what it kept under them.
  const d1Former = workerdFormat ? formerD1Names(config) : {};
  config = withResourceIds(config, format);
  const unsupported: string[] = [];
  // What this host supports (host-support.ts): the same table hostDescription() publishes.
  const support = bindingSupport(host);
  const reasonOf = (kind: BindingKind) => {
    const s = support[kind];
    return s.supported ? "" : s.requires;
  };
  for (const kind of BINDING_KINDS)
    if (!support[kind].supported && configured((config as Record<string, unknown>)[kind])) {
      // Kinds that depend on the host report per binding, below.
      if (
        kind === "ai" ||
        kind === "browser" ||
        kind === "containers" ||
        kind === "services" ||
        kind === "worker_loaders"
      )
        continue;
      unsupported.push(`${kind} (${reasonOf(kind)})`);
    }
  const durableObjects: NonNullable<CellRuntimeOptions["durableObjects"]> = {};
  // Class migrations, applied once per tag and recorded with the project's data (#182).
  // `new_classes` are KV-backed on Cloudflare; SQLite here (a superset).
  // In workerd's format, as workerd serve derives them from the config, with nothing recorded.
  const classes = workerdFormat
    ? workerdClassMigrations(
        config.migrations ?? [],
        (config.durable_objects?.bindings ?? []).map((b) => b.class_name),
      )
    : applyClassMigrations(host.openSql, config.migrations ?? [], {
        bucket: !!host.storage,
      });
  unsupported.push(...classes.unsupported);
  // wrangler's module rule types: the bundles apply CompiledWasm, Data and Text (module-rules.ts)
  for (const [i, r] of (config.rules ?? []).entries())
    if (!["ESModule", "CommonJS", "CompiledWasm", "Data", "Text"].includes(r.type))
      unsupported.push(`rules[${i}].type "${r.type}"`);
  const containerImages: Record<string, ContainerSpec> = {};
  for (const c of config.containers ?? []) {
    const image = config.cellb?.containers?.[c.class_name];
    if (!image)
      unsupported.push(
        `containers[${c.class_name}] (no image for cellb: add cellb.containers.${c.class_name})`,
      );
    else if (!support.containers.supported)
      unsupported.push(`containers[${c.class_name}] (${reasonOf("containers")})`);
    else if (Object.values(image.files ?? {}).some(isFileReference))
      unsupported.push(
        `containers[${c.class_name}] (file references of cellb.containers.${c.class_name} were not read)`,
      );
    else containerImages[c.class_name] = { ...image, packages: image.packages ?? [] };
  }
  for (const b of config.durable_objects?.bindings ?? []) {
    if (b.script_name) unsupported.push(`durable_objects.bindings[${b.name}].script_name`);
    const deletedBy = classes.deletedBy(b.class_name);
    let storageName = classes.storageOf(b.class_name);
    if (storageName === undefined && deletedBy !== undefined) {
      // As Cloudflare refuses a deploy that binds a deleted class.
      unsupported.push(
        `durable_objects.bindings[${b.name}]: class "${b.class_name}" was deleted by migration "${deletedBy}"`,
      );
      continue;
    }
    if (storageName === undefined) {
      // A class no migration created keeps its own name, unless a migrated class's objects are
      // stored under it.
      if (classes.taken(b.class_name)) {
        unsupported.push(
          `durable_objects.bindings[${b.name}]: class "${b.class_name}" is not created by a migration, and another class's objects are stored under its name`,
        );
        continue;
      }
      storageName = b.class_name;
    }
    durableObjects[b.name] = {
      className: b.class_name,
      ...(storageName !== b.class_name ? { storageName } : {}),
    };
  }
  // As on workerd, ctx.exports.<Class> is a namespace for every migrated class, bound or not:
  // a class with no binding gets one that only routes calls, kept out of env (#386).
  const bound = new Set(Object.values(durableObjects).map((d) => d.className));
  for (const c of classes.live()) {
    if (bound.has(c) || typeof (module as Record<string, unknown>)[c] !== "function") continue;
    const storageName = classes.storageOf(c);
    durableObjects[`${EXPORTS_OBJECTS}${c}`] = {
      className: c,
      exportsOnly: true,
      ...(storageName !== c ? { storageName } : {}),
    };
  }
  const worker: WorkerModule = { ...module };
  // KV: workerd's own service (vendor/workerd-services/kv.js), as `workerd serve` runs it: its
  // namespaces are its Durable Objects, kept where and as workerd serve keeps them.
  let kv: ReturnType<NonNullable<ProjectBindings["kv"]>["workerdKv"]> | undefined;
  if (config.kv_namespaces?.length) {
    // On a store several nodes or threads share, its values over 64 KiB are in the store, as a
    // workerd cluster keeps them in its bucket; a fleet's nodes (which own cells) are a cluster's.
    const shared = host.storage?.services ?? host.servicesBucket;
    const clustered = !!shared && host.storage?.ownership !== undefined;
    kv = binding(host, "kv", "kv_namespaces").workerdKv({
      files: host.stateFiles ?? host.files,
      ...(shared && { bucket: shared, clustered }),
    });
    // workerd serve makes the blobs' disk at start, before any value needs it: `kv/blobs/`, or
    // in a cluster the cache's, `kv/blob-cache/`.
    const disk = !shared ? "/kv/blobs" : clustered ? "/kv/blob-cache" : undefined;
    if (disk) void (host.stateFiles ?? host.files).mkdir(disk).catch(() => {});
    worker.__WorkerdKVNamespace = kv.KVNamespace as never;
    durableObjects[KV_OBJECTS] = {
      className: "__WorkerdKVNamespace",
      env: kv.env,
      workerdState: kv.state,
    };
  }
  // D1: workerd's D1 Worker's objects, with the env it gives them (`DATABASE`; in workerd's
  // format also the objects databases were kept in before, to move them in).
  const d1Env: Record<string, unknown> = {};
  if (config.d1_databases?.length) {
    const d1 = binding(host, "d1", "d1_databases");
    worker.__D1Database = d1.D1DatabaseObject;
    if (workerdFormat) {
      worker.__D1Legacy = d1.LegacyD1Object;
      durableObjects[D1_OBJECTS] = {
        className: "__D1Database",
        env: d1Env,
        workerdState: D1_WORKERD_STATE,
      };
      durableObjects[D1_LEGACY_OBJECTS] = { className: "__D1Legacy", storageName: "__D1Database" };
    } else durableObjects[D1_OBJECTS] = { className: "__D1Database", env: d1Env };
  }
  // Queues: every queue is a cell of a runtime-supplied class (as on celld).
  const consumers = new Map((config.queues?.consumers ?? []).map((c) => [c.queue, c]));
  // workerd's own Queues service (vendor/workerd-services/queues.js), as `workerd serve` runs it:
  // a queue's shard is its Durable Object, kept where and as workerd serve keeps it.
  let queueDispatcher: QueueDispatcher | undefined;
  let queues: ReturnType<NonNullable<ProjectBindings["queues"]>["workerdQueues"]> | undefined;
  if (config.queues?.producers?.length || consumers.size) {
    queues = binding(host, "queues", "queues").workerdQueues({
      consumers: [...consumers.values()],
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      runConsumer: (batch) => queueDispatcher!.deliver(batch as never),
      // A fleet's nodes (which own cells) are a cluster's: each sends to shards of its own.
      clustered: host.storage?.ownership !== undefined,
    });
    worker.__WorkerdQueueShard = queues.QueueShard as never;
    durableObjects[QUEUE_OBJECTS] = {
      className: "__WorkerdQueueShard",
      env: queues.env,
      workerdState: queues.state,
    };
  }
  // On a bucket (or an LTX store of this node's), the cells an older CellB kept KV and queues in
  // are the runtime's (one node owns each at a time): their data moves inside them, through the
  // runtime (migrateCelldData). The values CellB kept as files (over 1 MiB) are in the project's
  // files; those over workerd KV's inline limit move into the store's blobs, which every node of
  // a shared store reads.
  const celldCells: CelldCellsEnv & Record<string, unknown> = { log: host.log, files: host.files };
  const celldHeld = holdsOf(host) !== undefined;
  if (celldHeld && kv) {
    const k = kv;
    celldCells.kv = (namespace) => k.direct(namespace);
    worker.__CelldKvCell = binding(host, "kv", "kv_namespaces").CelldKvCell as never;
    durableObjects[CELLD_KV_OBJECTS] = {
      className: "__CelldKvCell",
      storageName: "__KvNamespace",
      env: celldCells,
    };
  }
  if (celldHeld && queues) {
    const q = queues;
    celldCells.queue = (queue) => q.direct(queue);
    worker.__CelldQueueCell = binding(host, "queues", "queues").CelldQueueCell as never;
    durableObjects[CELLD_QUEUE_OBJECTS] = {
      className: "__CelldQueueCell",
      storageName: "__Queue",
      env: celldCells,
    };
  }
  // R2 on a workerd cluster's bucket is workerd's (`v1/services/r2/`); the objects an older
  // CellB kept there in celld's layout (`r2/<bucket>/`) move in, inside a cell of their own per
  // R2 bucket, owned by one node (bindings/r2-cluster.ts).
  const r2Cluster = clusterServicesOf(host);
  if (r2Cluster && config.r2_buckets?.length) {
    worker.__CelldR2Move = binding(host, "r2Cluster", "r2_buckets").CelldR2Move as never;
    durableObjects[CELLD_R2_OBJECTS] = {
      className: "__CelldR2Move",
      storageName: "__R2Move",
      env: {
        objects: r2Cluster.objects,
        services: r2Cluster.services,
        log: host.log,
        authorized: host.storage?.authorized,
      },
    };
  }
  // Workflows: workerd's own engine (vendor/workerd-workflows), as `workerd serve` runs it: a
  // service of its own whose Durable Objects are the instances, one namespace per Workflow
  // (bindings/workflows.ts).
  let workflows:
    | ReturnType<NonNullable<ProjectBindings["workflows"]>["workerdWorkflows"]>
    | undefined;
  const workflowProps = new Map<string, Record<string, unknown>>();
  /** The `workflows` entries kept: several of one name are bindings of one Workflow. */
  let workflowBindings: WorkflowConfig[] = [];
  /** The namespace keys of the Workflows' instances, by storage name, where they are workerd's. */
  const workflowKeys: Record<string, string> = {};
  const formerWorkflowKeys: Record<string, FormerKey> = {};
  /** `ctx.exports.<Class>` of each Workflow's class: a binding of the Workflow, not env's. */
  const workflowExports: Record<string, unknown> = {};
  if (config.workflows?.length) {
    const impl = binding(host, "workflows", "workflows");
    // The Worker's name as `workerd serve` serves it.
    const served = config.name ?? "main";
    const valid = config.workflows.filter((w) => {
      const refused =
        impl.refusal(w, served) ??
        (typeof module[w.class_name] === "function"
          ? undefined
          : `workflows[${w.binding}]: class "${w.class_name}" is not exported`);
      if (refused) unsupported.push(refused);
      return !refused;
    });
    // Two Workflows of one class, or two different ones of one name: refused as workerd serve
    // refuses them (statewalker/cellb.dev#533's follow-ups); the first is kept.
    const { kept: usable, refused } = impl.workflowConflicts(valid, served);
    unsupported.push(...refused);
    workflowBindings = usable;
    workflows = impl.workerdWorkflows({
      workflows: usable,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
    });
    for (const w of usable) {
      if (workflowProps.has(w.name)) continue; // another binding of a Workflow
      const className = workflows.namespaceClass(w.name);
      // `workflowClass` is set once the runtime is (a loopback stub of the class).
      const props = workflows.props(w, undefined);
      // As workerd (`workflow_namespace_key`): with no Worker's name, in `workflows/`. On a bucket
      // and over shards the instances keep the key CellB gave them first: other nodes and other
      // shards hold them by it.
      if (workerdFormat && !host.storage && !host.route) {
        workflowKeys[className] = className;
        formerWorkflowKeys[className] = {
          key: namespaceKey(config.name ?? "worker", className, "workerd"),
          nameOf: impl.instanceIdIn,
        };
      }
      workflowProps.set(w.name, props);
      worker[className] = workflows.Engine as never;
      // The engine is a bundled Worker dated 2026-01-01: its objects serialize errors legacy.
      durableObjects[`${WORKFLOW_OBJECTS}${w.name}`] = {
        className,
        env: workflows.env,
        props,
        enhancedErrors: false,
        resumes: true,
      };
      // ctx.exports' binding of the Workflow: the Worker's calls in its mode, the engine's legacy.
      workflowExports[w.class_name] ??= workflows.binding(
        entrypointStub(
          workflows.WorkflowBinding,
          workflows.env,
          { workflow: w.name },
          undefined,
          undefined,
          { args: enhancedErrorSerialization(config), results: false },
        ) as never,
      );
    }
  }
  // Cron Triggers in workerd's format: workerd's own cron service (vendor/workerd-services/cron.js),
  // as `workerd serve` runs it: each Worker's schedule is its Durable Object's alarm, kept where
  // and as workerd serve keeps it (`cron/Schedule/`). celld's format keeps celld's scheduler
  // (startCronTriggers, below).
  const crons = config.triggers?.crons ?? [];
  const scheduled = crons.length ? defaultHandler(module.default, "scheduled") : undefined;
  if (crons.length && !scheduled) unsupported.push("triggers.crons without a scheduled() handler");
  let cron: ReturnType<NonNullable<ProjectBindings["cron"]>["workerdCron"]> | undefined;
  let runCron: ((c: unknown) => Promise<void>) | undefined;
  if (scheduled && workerdFormat) {
    const impl = binding(host, "cron", "triggers.crons");
    const target = config.name ?? "worker";
    const refused = impl.cronTargetRefusal(target);
    if (refused) unsupported.push(refused);
    else {
      cron = impl.workerdCron({
        target,
        crons,
        runScheduled: (c) => runCron!(c),
        now: () => (host.clock ?? systemClock).now(),
      });
      worker.__WorkerdSchedule = cron.Schedule as never;
      durableObjects[CRON_OBJECTS] = {
        className: "__WorkerdSchedule",
        env: cron.env,
        workerdState: cron.state,
      };
    }
  }
  if (config.ai && !support.ai.supported)
    unsupported.push(`ai[${config.ai.binding}] (Workers AI: ${reasonOf("ai")})`);
  if (config.browser && !support.browser.supported)
    unsupported.push(`browser[${config.browser.binding}] (Browser Run: ${reasonOf("browser")})`);
  for (const s of config.services ?? [])
    if (s.service !== config.name && !support.services.supported)
      unsupported.push(`services[${s.binding}] → "${s.service}" (${reasonOf("services")})`);
  // How the project's Fetchers follow redirects (statewalker/cellb.dev#532).
  const redirects = redirectsOf(config);
  const sqlExtensions: string[] = [];
  // The flags CellB acts on are read where they act (KNOWN_COMPATIBILITY_FLAGS says where).
  for (const f of config.compatibility_flags ?? []) {
    if (!(KNOWN_COMPATIBILITY_FLAGS as readonly string[]).includes(f))
      unsupported.push(`compatibility_flags: ${f}`);
    else if (f === "sqlite_vec") sqlExtensions.push("sqlite_vec"); // vec0 virtual tables
  }
  // What workerd refuses to start with.
  for (const [enable, disable] of contradictoryCompatibilityFlags(config.compatibility_flags))
    unsupported.push(
      `compatibility_flags: mutually contradictory: ${enable} vs ${disable} (workerd refuses them)`,
    );
  // A date workerd cannot parse, newer than the pinned workerd supports, or after today (UTC, by
  // the host's clock): CellB runs the project, each flag on by its date.
  if (config.compatibility_date !== undefined) {
    const today = new Date((host.clock ?? systemClock).now()).toISOString().slice(0, 10);
    for (const refusal of compatibilityDateRefusals(config.compatibility_date, today))
      unsupported.push(
        `compatibility_date: ${config.compatibility_date} (workerd refuses it: ${refusal})`,
      );
  }
  // As workerd serve warns at startup, on the host's log: each flag the date turns on anyway.
  for (const redundant of redundantCompatibilityFlags(
    config.compatibility_date,
    config.compatibility_flags,
  ))
    (host.log ?? console.warn)(
      `service ${config.name ?? "worker"}: ${redundantFlagWarning(redundant)}`,
    );
  // What the project's date leaves off but CellB always behaves as on (the compatibility matrix's
  // `differs` as enabled): the project gets the new behaviour where workerd gives the old one.
  // A warning, not `unsupported`: the project runs, and nearly every dated project has some.
  const warnings: string[] = [];
  if (config.compatibility_date)
    for (const off of alwaysOnFlagsOffByDate(config.compatibility_date, config.compatibility_flags))
      warnings.push(
        `compatibility_date: ${off.flag} is off until ${off.from}${off.with ? ` (implied by ${off.with})` : ""}, but CellB behaves as with it on`,
      );

  if (config.access?.dev && !host.access)
    warnings.push(
      'access.dev invents a signed-in visitor for local development only: ctx.access is undefined. A host gives it with access: "dev"',
    );

  const runtime = createCellRuntime({
    worker,
    // ctx.exports: the Worker's own exports, not the classes of the services added to `worker`.
    exportedModule: module,
    storedStubOrigins: storedStubOrigins(host.serviceName ?? config.name, host.services, redirects),
    workflowExports,
    redirects,
    durableObjects,
    vars: {
      ...config.vars,
      ...(config.version_metadata && {
        [config.version_metadata.binding]: versionMetadata(),
      }),
    },
    openSql: host.openSql,
    telemetry: host.telemetry,
    sqlExtensions,
    deleteAllPreservesAlarm: !deleteAllDeletesAlarm(config),
    requestSignal: requestSignalFlagsOf(config),
    sqlExperimental: (config.compatibility_flags ?? []).includes("experimental"),
    enhancedErrors: enhancedErrorSerialization(config),
    bindAsyncLocalStorageSnapshot: bindsAsyncLocalStorageSnapshot(config),
    scriptName: config.name ?? "worker",
    // The Worker's listener exceptions: the host's, which its bundle's globals share, else one
    // for the project's spec_compliant_dispatch_exceptions.
    dispatch:
      host.dispatch ??
      workerDispatch({
        policy: dispatchExceptionPolicyOf(config),
        name: config.name ?? "worker",
      }),
    // celld's fleet-wide namespaces for the resources several scripts can share (KV's and
    // queues' only to move an older CellB's data out of them).
    namespaceKeys: {
      __D1Database: "cells:v1:d1:__D1Database",
      __KvNamespace: "cells:v1:kv:__KvNamespace",
      __Queue: "cells:v1:queue:__Queue",
      // Its workerd uniqueKey (bucket/workerd-format.ts), of no script: one mover per R2 bucket.
      __R2Move: "CellbR2Move",
      ...workflowKeys,
    },
    formerKeys: formerWorkflowKeys,
    storage: host.storage,
    format,
    log: host.log,
    wakePollMs: host.wakePollMs,
    seedCell: host.seedCell,
    clock: host.clock,
    hibernateAfterMs: host.hibernateAfterMs,
    closeGraceMs: host.closeGraceMs,
    peers: host.peers,
    route: host.route,
    containers:
      host.containers && Object.keys(containerImages).length
        ? { engine: host.containers, images: containerImages }
        : undefined,
  });
  const env = runtime.env as Record<string, unknown>;
  registerProjectEntrypoints(runtime, module, env);
  if (config.ai && host.ai) env[config.ai.binding] = workersAi(host.ai);
  if (config.browser && host.browser) {
    const browser = browserRun(host.browser);
    env[config.browser.binding] = browser;
    const close = runtime.close.bind(runtime);
    runtime.close = async () => {
      browser.close();
      await close();
    };
  }
  if (config.images?.binding) env[config.images.binding] = imagesBinding(host.images);
  // The services reach their objects as SHARD; the Worker does not.
  if (kv) {
    kv.env.SHARD = env[KV_OBJECTS];
    delete env[KV_OBJECTS];
  }
  if (queues) {
    queues.env.SHARD = env[QUEUE_OBJECTS];
    delete env[QUEUE_OBJECTS];
  }
  const celldNamespaces = {
    kv: env[CELLD_KV_OBJECTS] as CelldNamespace | undefined,
    queues: env[CELLD_QUEUE_OBJECTS] as CelldNamespace | undefined,
  };
  delete env[CELLD_KV_OBJECTS];
  delete env[CELLD_QUEUE_OBJECTS];
  const r2Movers = env[CELLD_R2_OBJECTS] as R2Movers | undefined;
  delete env[CELLD_R2_OBJECTS];
  // KV: workerd's binding over the service, props {"namespace": <id, else the binding name>}.
  for (const ns of config.kv_namespaces ?? []) env[ns.binding] = kv!.binding(ns.id ?? ns.binding);
  for (const p of config.queues?.producers ?? [])
    env[p.binding] = queues!.producer(p.queue, p.delivery_delay ?? 0);
  migrateCelldData(host, config, kv, queues, celldNamespaces);
  if (consumers.size) {
    const handler = defaultHandler(module.default, "queue");
    if (!handler) unsupported.push("queues.consumers without a queue() handler");
    queueDispatcher = {
      deliver: async (batch) => {
        const pending: Promise<unknown>[] = [];
        const b = batch as { queue?: string; messages?: unknown[] };
        await runtime.runTracedEvent(
          { type: "queue", queueName: b.queue ?? "", batchSize: b.messages?.length ?? 0 },
          async () =>
            handler?.(
              batch,
              env,
              asExecutionContext({
                waitUntil: (p: Promise<unknown>) => pending.push(p),
                passThroughOnException() {},
              }),
            ),
        );
        await Promise.allSettled(pending);
      },
    };
  }
  // The isolates of loaded Workers end with the runtime (on Node, a worker thread's port would
  // keep the process alive; in a browser, a Dedicated Worker would outlive the runtime).
  const isolated = host.isolatedModules as
    | (ModuleLoader & {
        warm?(limits?: LoadedLimits): void;
        close?(): void | Promise<void>;
        limitsMemory?: boolean;
      })
    | undefined;
  for (const l of config.worker_loaders ?? [])
    checkMemoryMb(`worker_loaders binding "${l.binding}" limits.memory_mb`, l.limits?.memory_mb);
  // An isolate started as the project loads: the first loaded Worker does not wait for one (#460).
  if (config.worker_loaders?.length) {
    const memoryMb = config.worker_loaders[0].limits?.memory_mb;
    isolated?.warm?.(memoryMb === undefined ? undefined : { memoryMb });
  }
  if (config.worker_loaders?.length && isolated?.close) {
    const close = runtime.close.bind(runtime);
    runtime.close = async () => {
      await close();
      await isolated.close?.();
    };
  }
  // Loaded code without a `globalOutbound` of its own reaches the internet as the project does.
  const internet = {
    fetch: workersFetch(host.workerFetch ?? guardedFetch(hostFetch, workerNetwork(host.network))),
    [NETWORK_OPTIONS]: host.network,
  };
  // Its properties say what the isolates do (`warm`, `close`, `limitsMemory`): kept.
  const { isolates, loadModules } = host;
  const isolating =
    isolated && isolates && loadModules
      ? Object.assign(
          ((id, ...rest) => (isolates(id) ? isolated : loadModules)(id, ...rest)) as ModuleLoader,
          isolated,
        )
      : isolated;
  for (const l of config.worker_loaders ?? []) {
    // support.worker_loaders is host.loadModules' presence (host-support.ts)
    if (!support.worker_loaders.supported || !host.loadModules) {
      unsupported.push(`worker_loaders[${l.binding}] (${reasonOf("worker_loaders")})`);
      continue;
    }
    const { workerLoader } = binding(host, "workerLoader", "worker_loaders");
    const memoryMb = l.limits?.memory_mb;
    if (memoryMb && !isolated?.limitsMemory)
      warnings.push(
        `worker_loaders binding "${l.binding}" sets limits.memory_mb (${memoryMb}), which this host does not apply: its loaded Workers have no memory limit of their own.`,
      );
    const limits = memoryMb === undefined ? undefined : { memoryMb };
    const enhancedErrors = enhancedErrorSerialization(config);
    env[l.binding] = isolating
      ? workerLoader(withInternet(isolating, internet), {
          enhancedErrors,
          redirects,
          limits,
        }) // facets of loaded code run in the isolate as well
      : workerLoader(withInternet(host.loadModules, internet), { enhancedErrors, redirects });
  }
  const runScheduled = (c: unknown, x: unknown) =>
    runtime.runTracedEvent(
      {
        type: "scheduled",
        cron: (c as { cron: string }).cron,
        scheduledTime: (c as { scheduledTime: number }).scheduledTime,
      },
      async () => scheduled?.(c, env, x as object),
    );
  if (cron) {
    // The service reaches its objects as SCHEDULE; the Worker does not.
    cron.env.SCHEDULE = env[CRON_OBJECTS];
    delete env[CRON_OBJECTS];
    runCron = async (c) => {
      const pending: Promise<unknown>[] = [];
      try {
        await runScheduled(
          c,
          asExecutionContext({
            waitUntil: (p: Promise<unknown>) => pending.push(p),
            passThroughOnException() {},
          }),
        );
      } finally {
        await Promise.allSettled(pending);
      }
    };
    // workerd sends the service one scheduled event at startup, which arms every schedule.
    const started = startWorkerdCron(host, cron).catch((e) =>
      console.error("cellb: arming the cron triggers failed", e),
    );
    const close = runtime.close.bind(runtime);
    runtime.close = async () => {
      await started;
      await close();
    };
  } else if (scheduled && !workerdFormat) {
    // Cron Triggers in celld's format (validated at load time like `celld deploy` does).
    {
      const db = host.openSql("__cellb/cron");
      const stop = binding(host, "cron", "triggers.crons").startCronTriggers(
        crons,
        runScheduled,
        host.clock ?? systemClock,
        cronState(db),
      );
      const close = runtime.close.bind(runtime);
      runtime.close = async () => {
        stop();
        db.close();
        await close();
      };
    }
  }
  // Static assets: routed before the Worker; `assets.binding` exposes env.ASSETS.
  if (config.assets) {
    const hasWorker = defaultHandler(module.default, "fetch") !== undefined;
    const assets = binding(host, "assets", "assets").createAssets(
      host.assetFiles ?? new Map(),
      config.assets,
      hasWorker,
      {
        navigationPrefersAssetServing: navigationPrefersAssetServing(config),
        redirects,
        // As workerd serve's `service_warning`: its assets service is `<name>-assets`.
        warn: (message) =>
          (host.log ?? console.warn)(`service ${config.name ?? "worker"}-assets: ${message}`),
      },
    );
    if (config.assets.binding) env[config.assets.binding] = assets.binding;
    const workerFetch = runtime.fetch.bind(runtime);
    // An asset leaves as workerd sends it: with its reason phrase (statewalker/cellb.dev#274).
    runtime.fetch = async (req) => sentResponse(await assets.fetch(req, workerFetch));
  }
  for (const w of workflowBindings) {
    if (!workflows) break;
    const key = `${WORKFLOW_OBJECTS}${w.name}`;
    // Each side of the engine's RPCs writes in its own Worker's mode: the engine legacy, the
    // Workflow's `run()`, its callbacks and the Worker's binding calls the project's.
    const workflowErrors = enhancedErrorSerialization(config);
    const props = workflowProps.get(w.name);
    if (props && key in env) {
      // The engine reaches the instances as `workflow:<name>`; the Worker does not. Once per
      // Workflow: its other entries are more bindings of it.
      const instances = env[key] as { idFromName(name: string): { toString(): string } };
      workflows.env[workflows.namespaceBinding(w.name)] = workflows.namespaceAcross(
        instances as never,
      );
      delete env[key];
      props.workflowClass = workflows.workflowClassAcross(
        entrypointStub(module[w.class_name], env, undefined, runtime.exports, undefined, {
          args: false,
          results: workflowErrors,
        }) as never,
        {
          enhancedErrors: workflowErrors,
          // An instance is its Workflow's object named by the instance id (the engine's binding).
          objectId: (id) => instances.idFromName(id).toString(),
        },
      );
    }
    env[w.binding] = workflows.binding(
      entrypointStub(
        workflows.WorkflowBinding,
        workflows.env,
        { workflow: w.name },
        undefined,
        undefined,
        { args: workflowErrors, results: false },
      ) as never,
    );
  }
  // Service bindings to this script's own entrypoints (a celld fleet runs one application):
  // default export or a named WorkerEntrypoint, with fetch() and JS RPC.
  for (const s of config.services ?? []) {
    if (s.service !== config.name) {
      // Another project: wherever the host places it at each call.
      if (host.services) env[s.binding] = serviceBinding(s, host.services, redirects);
      continue;
    }
    const target = s.entrypoint ? module[s.entrypoint] : module.default;
    if (!target)
      unsupported.push(`services[${s.binding}].entrypoint "${s.entrypoint}" is not exported`);
    else
      env[s.binding] = entrypointStub(
        target,
        env,
        s.props,
        runtime.exports,
        redirects,
        enhancedErrorSerialization(config),
        requestSignalFlagsOf(config),
        // A request of its own, as workerd runs each call (#597).
        (fn) => runtime.runEvent(fn),
      );
  }
  // R2: on a workerd cluster's bucket, workerd's engine over the bucket's `v1/services/r2/`, as a
  // node of workerd's cluster keeps it (cli/project.rs `r2_services` when joining); on a celld
  // fleet's bucket, celld's layout (`r2/<bucket>/`), which celld's nodes read; otherwise the
  // state is `workerd serve`'s (`<state>/r2/`, one store for every bucket, workerd's engine).
  for (const r2 of config.r2_buckets ?? []) {
    if (r2Cluster) {
      const { clusterR2, holdsCelldR2, movingR2 } = binding(host, "r2Cluster", "r2_buckets");
      const { r2BucketOverEngine } = binding(host, "r2Workerd", "r2_buckets");
      const bucket = r2.bucket_name;
      const movers = r2Movers;
      const log = host.log ?? console.warn;
      // Its calls wait while the store's listing finds objects of CellB 0.30's to move in.
      const engine = movingR2(clusterR2(r2Cluster.services), async () => {
        if (!movers || !(await holdsCelldR2(r2Cluster.objects, bucket))) return;
        await moveCelldCells("R2 bucket", [bucket], log, (b) => ({
          cellKey: `r2/${b}/`,
          move: () => movers.getByName(b).moveR2(b),
        }));
      });
      env[r2.binding] = r2BucketOverEngine(engine, bucket);
    } else if (host.storage?.objects) {
      const { r2BucketOn } = binding(host, "r2", "r2_buckets");
      const { celldR2Backend } = binding(host, "r2Celld", "r2_buckets");
      env[r2.binding] = r2BucketOn(
        celldR2Backend(host.storage.objects, r2.bucket_name),
        r2.binding,
      );
    } else {
      const { r2BucketOverEngine, workerdR2 } = binding(host, "r2Workerd", "r2_buckets");
      env[r2.binding] = r2BucketOverEngine(
        // The engine of the thread that keeps the store, else the state directory's `r2/`, where
        // workerd serve keeps it (statewalker/cellb.dev#274, #540).
        host.sharedServices?.r2 ?? workerdR2(host.stateFiles ?? host.files),
        r2.bucket_name,
      );
    }
  }
  // workerd's d1-api.ts client over workerd's D1 Worker's entrypoint (bindings/d1.ts), with the
  // props and env `workerd serve` gives it (cli/project.rs `d1_services`).
  if (config.d1_databases?.length) {
    const { D1_LEGACY, D1_LEGACY_NAMES, D1_FORMER_NAMES, D1_HELD } = binding(
      host,
      "d1",
      "d1_databases",
    );
    // The D1 service reaches its objects as DATABASE; the Worker does not.
    d1Env.DATABASE = env[D1_OBJECTS];
    delete env[D1_OBJECTS];
    // Only the databases kept before are asked for: asking opens (so creates) an object, and a
    // data directory holds no object workerd serve's does not. On a bucket (or an LTX store) the
    // store's own listing tells, which the D1 object asks before it opens one (`D1_HELD`); the
    // opener's files there are only this node's copies.
    const holds = holdsOf(host);
    const has = holds ? undefined : host.openSql.has?.bind(host.openSql);
    const ownStorage = workerdStateStorage(D1_WORKERD_STATE.dir);
    const kept = (storage: string, ns: string, name: string) =>
      !has || has(`${storage}/${idFromName(ns, name)}`);
    const former = Object.entries(d1Former).filter(([, f]) =>
      kept(ownStorage, D1_WORKERD_STATE.uniqueKey, f),
    );
    if (former.length) d1Env[D1_FORMER_NAMES] = Object.fromEntries(former);
    if (env[D1_LEGACY_OBJECTS]) {
      const names = (config.d1_databases ?? [])
        .map((d) => (workerdFormat && d.preview_database_id) || d.database_id)
        .flatMap((n) => (n && d1Former[n] ? [d1Former[n], n] : n ? [n] : []))
        .filter((n) => kept("__D1Database", "cells:v1:d1:__D1Database", n));
      if (!has || names.length) {
        d1Env[D1_LEGACY] = env[D1_LEGACY_OBJECTS];
        if (has) d1Env[D1_LEGACY_NAMES] = names;
      }
    }
    if (holds)
      d1Env[D1_HELD] = (legacy: boolean, name: string) =>
        holds(
          legacy
            ? `__D1Database/${idFromName("cells:v1:d1:__D1Database", name)}`
            : `${ownStorage}/${idFromName(D1_WORKERD_STATE.uniqueKey, name)}`,
        );
    delete env[D1_LEGACY_OBJECTS];
  }
  for (const d1 of config.d1_databases ?? []) {
    const { makeD1Binding, d1Fetcher } = binding(host, "d1", "d1_databases");
    // workerd serve names a database by its `preview_database_id`, else its `database_id`.
    const database = (workerdFormat && d1.preview_database_id) || d1.database_id;
    env[d1.binding] = makeD1Binding({
      fetcher: d1Fetcher(d1Env.DATABASE, database as string) as never,
    });
  }
  // The Cache API's service (bindings/cache.ts): workerd serve's `<state>/cache/` (memory on a
  // host without a data directory, which keeps every service in memory); with celld's layout,
  // the project's files' `cache/`, as `<state>/cache/` marks workerd's (core/storage-format.ts).
  // The thread that keeps the project's cache serves it to the others (statewalker/cellb.dev#565).
  setCacheService(
    runtime,
    host.sharedServices?.cache ??
      new CacheDirectory(workerdFormat ? (host.stateFiles ?? host.files) : host.files, {
        root: "/cache",
        now: () => (host.clock ?? systemClock).now(),
      }),
  );
  inBindingOrder(env);
  // Before everything that answers a request, the static assets too, as Access is on Cloudflare.
  if (host.access)
    runtime.fetch = withAccess(runtime.fetch.bind(runtime), host.access, config.access, {
      fetch: hostFetch,
      now: () => (host.clock ?? systemClock).now(),
      log: host.log ?? console.warn,
    });
  return { runtime, unsupported, warnings };
}

/**
 * Puts `env`'s keys in the order workerd serve gives a Worker its bindings: by name, vars and
 * bindings of every kind together (cli/project.rs keeps them in one `BTreeMap`, so in the byte
 * order of their UTF-8 names). The object stays the one the Worker's handlers and objects hold.
 */
function inBindingOrder(env: Record<string, unknown>): void {
  const names = Object.keys(env).sort(byUtf8);
  const entries = names.map((k) => [k, Object.getOwnPropertyDescriptor(env, k)] as const);
  for (const k of names) delete env[k];
  for (const [k, d] of entries) Object.defineProperty(env, k, d as PropertyDescriptor);
}

/** UTF-8 byte order of two strings: their code points' order (UTF-16 units differ past U+FFFF). */
function byUtf8(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = (x[i].codePointAt(0) as number) - (y[i].codePointAt(0) as number);
    if (d) return d;
  }
  return x.length - y.length;
}

/**
 * Arms workerd's cron service's schedules, after moving in the state CellB kept before in
 * workerd's format (`__cellb_cron.sqlite`, the last occurrence each expression fired): its latest
 * becomes the schedule's `fired`, and the file goes.
 */
async function startWorkerdCron(
  host: ProjectHost,
  cron: ReturnType<NonNullable<ProjectBindings["cron"]>["workerdCron"]>,
) {
  let lastFired: number | undefined;
  const had = host.openSql.has?.(LEGACY_CRON);
  if (had) {
    const db = host.openSql(LEGACY_CRON);
    try {
      const has = db.exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cron_state'",
        [],
      ).rows.length;
      const row = has ? db.exec("SELECT max(scheduled_time) FROM cron_state", []).rows[0] : [];
      if (row?.[0] != null) lastFired = Number(row[0]);
    } finally {
      db.close();
    }
  }
  await cron.start(lastFired);
  if (had) host.openSql.removeOwn?.(LEGACY_CRON);
}

/** Last fired occurrence per cron expression, in a small SQLite database of the host. */
function cronState(db: ReturnType<ProjectHost["openSql"]>) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS cron_state (expression TEXT PRIMARY KEY, scheduled_time INTEGER)",
    [],
  );
  return {
    get: (e: string) => {
      const row = db.exec("SELECT scheduled_time FROM cron_state WHERE expression = ?", [e])
        .rows[0];
      return row ? Number(row[0]) : undefined;
    },
    set: (e: string, t: number) =>
      void db.exec("INSERT OR REPLACE INTO cron_state (expression, scheduled_time) VALUES (?, ?)", [
        e,
        t,
      ]),
  };
}

/**
 * KV namespaces and D1 databases may omit their ids: wrangler provisions them on deploy, and
 * framework builds (Astro's Cloudflare adapter, for one) emit such entries. A KV namespace
 * then takes its binding name as id; a D1 database its `database_name`, else its binding name,
 * or in workerd's format its binding name alone, as `workerd serve` names it (cli/project.rs,
 * statewalker/cellb.dev#516). Entries with ids are kept as they are, so storage shared with
 * celld keeps its names.
 */
export function withResourceIds(config: WranglerConfig, format?: StorageFormat): WranglerConfig {
  const kv = config.kv_namespaces;
  const d1 = config.d1_databases;
  if (!kv?.some((n) => !n.id) && !d1?.some((d) => !d.database_id)) return config;
  return {
    ...config,
    kv_namespaces: kv?.map((n) => (n.id ? n : { ...n, id: n.binding })),
    d1_databases: d1?.map((d) =>
      d.database_id || (format === "workerd" && d.preview_database_id)
        ? d
        : { ...d, database_id: (format === "workerd" ? undefined : d.database_name) ?? d.binding },
    ),
  };
}

/**
 * In workerd's format, the names CellB gave D1 databases without an id before
 * statewalker/cellb.dev#516 (their `database_name`), by the name workerd serve gives them (the
 * binding's): d1.ts moves such a database in on its first open.
 */
function formerD1Names(config: WranglerConfig): Record<string, string> {
  const former: Record<string, string> = {};
  for (const d of config.d1_databases ?? [])
    if (
      !d.database_id &&
      !d.preview_database_id &&
      d.database_name &&
      d.database_name !== d.binding
    )
      former[d.binding] = d.database_name;
  return former;
}

/**
 * Refuses a project CellB cannot run as configured: one without `main` or `assets`, or a Python
 * Worker. workerd runs Python Workers (Pyodide, the `python_workers` flag) only from
 * config.capnp; its `serve` of a wrangler config refuses a `.py` main too. CellB has no Pyodide
 * runtime (statewalker/cellb.dev#400): Python runs here in a container (`@statewalker/cellb-containers`).
 */
export function checkRunnableConfig(config: WranglerConfig): void {
  if (!config.main && !config.assets)
    throw new Error("wrangler config has neither `main` nor `assets`");
  // Only a Python main module: the flag alone changes nothing for a JavaScript Worker, which
  // ran before and still runs.
  const python = config.main?.endsWith(".py") ? `${config.main} is a Python Worker` : undefined;
  if (python)
    throw new Error(
      `${python}: CellB does not run Python Workers (workerd runs them from config.capnp only). ` +
        "Run Python in a container class instead (@statewalker/cellb-containers, python/python).",
    );
}

/**
 * The enable names of the compatibility flags on for `config`, as workerd compiles its
 * compatibility date and flags (compatibility-flags.ts).
 */
export function compatibilityFlagsOf(config: WranglerConfig): ReadonlySet<string> {
  return compileCompatibilityFlags(config.compatibility_date, config.compatibility_flags);
}

/** Whether the flag `enable` (its enable name) is on for `config`. */
export function compatibilityFlagOn(config: WranglerConfig, enable: string): boolean {
  return compatibilityFlagsOf(config).has(enable);
}

/**
 * The `Cloudflare` global workerd gives a Worker whose compiled flags are `flags`
 * (compatibilityFlagsOf, or a loaded Worker's own): its `compatibilityFlags` are every flag of the
 * schema, `true` or `false` (compatibilityFlagsObject), and with `set_tostring_tag` it is an
 * `[object Cloudflare]` (core/workerd-extensions.ts). One per Worker: the hosts substitute it for
 * the global in the Worker's code, as `navigator`.
 */
export function cloudflareGlobalOf(flags: ReadonlySet<string>): object {
  return cloudflareGlobal(compatibilityFlagsObject(flags), {
    toStringTag: flags.has("set_tostring_tag"),
  });
}

/**
 * Whether `config` has Node.js compatibility, as workerd's `isNodeJsCompatEnabled`: `nodejs_compat`
 * or `nodejs_compat_v2` on, by flag or (from compatibility date 2026-08-04) by date; turning it
 * off for such a date takes both `no_nodejs_compat` and `no_nodejs_compat_v2`. Other
 * `nodejs_compat_*` flags (the process.env ones) tune it and do nothing without it.
 */
export function hasNodeCompat(config: WranglerConfig): boolean {
  return (
    compatibilityFlagOn(config, "nodejs_compat") || compatibilityFlagOn(config, "nodejs_compat_v2")
  );
}

/**
 * workerd's `nodejs_als` (by flag; `no_nodejs_als` turns it off): `node:async_hooks` without
 * the rest of Node.js compatibility.
 */
export function hasNodeAls(config: WranglerConfig): boolean {
  return compatibilityFlagOn(config, "nodejs_als");
}

/**
 * Whether a browser bundle of the project gets CellB's Node.js polyfills: with Node.js
 * compatibility, or `nodejs_als` alone, whose `node:async_hooks` needs the polyfill and its
 * continuation tracking (the other polyfills come with them; workerd gives that module alone).
 */
export function bundlesNodePolyfills(config: WranglerConfig): boolean {
  return hasNodeCompat(config) || hasNodeAls(config);
}

/**
 * workerd's `delete_all_deletes_alarm` (on from compatibility date 2026-02-24, off with
 * `delete_all_preserves_alarm`): a Durable Object's `storage.deleteAll()` also deletes its alarm.
 */
export function deleteAllDeletesAlarm(config: WranglerConfig): boolean {
  return compatibilityFlagOn(config, "delete_all_deletes_alarm");
}

/**
 * workerd's request signal (ws/request-signal.ts): `enable_request_signal` (on from
 * compatibility date 2026-11-17, off with `disable_request_signal`) aborts an incoming request's
 * `signal` when its client goes away; `request_signal_passthrough` (by flag, off with
 * `no_request_signal_passthrough`) lets subrequests made with the request take it.
 */
export function requestSignalFlagsOf(config: WranglerConfig): {
  enabled: boolean;
  passthrough: boolean;
} {
  return {
    enabled: compatibilityFlagOn(config, "enable_request_signal"),
    passthrough: compatibilityFlagOn(config, "request_signal_passthrough"),
  };
}

/**
 * workerd's `navigator` global: `global_navigator` (on from compatibility date 2022-03-21, off
 * with `no_global_navigator`) gives it, and `enable_navigator_language` (on from 2025-05-19, off
 * with `disable_navigator_language`) its `language` and `languages` (workers-navigator.ts).
 */
export function navigatorFlagsOf(config: WranglerConfig): { global: boolean; language: boolean } {
  return {
    global: compatibilityFlagOn(config, "global_navigator"),
    language: compatibilityFlagOn(config, "enable_navigator_language"),
  };
}

/** The configuration files of a project folder, in the order celld reads them. */
export const WRANGLER_FILES = ["wrangler.jsonc", "wrangler.json"];

/**
 * workerd's `assets_navigation_prefers_asset_serving` (on from compatibility date 2025-04-01,
 * off with `assets_navigation_has_no_effect`): with a Worker and no static routing,
 * `not_found_handling` answers a navigation request.
 */
export function navigationPrefersAssetServing(config: WranglerConfig): boolean {
  return compatibilityFlagOn(config, "assets_navigation_prefers_asset_serving");
}

/**
 * The compatibility flags a project's `Request`, `Response`, `fetch()` and Fetchers read
 * (`requestPolicyOf`): redirects (`fetch_redirect_error`,
 * `strip_authorization_on_cross_origin_redirect`), methods, cache modes and bodies.
 */
export const redirectsOf = (config: WranglerConfig): RedirectPolicy => requestPolicyOf(config);

/**
 * A project's WebSocket compatibility flags, as workerd reads them: `websocket_standard_binary_type`
 * (on from compatibility date 2026-03-17, `no_websocket_standard_binary_type` turns it off),
 * `pedantic_wpt` (`non_pedantic_wpt` turns it off), `websocket_close_reason_byte_limit` (on
 * from 2026-03-03, `no_websocket_close_reason_byte_limit` turns it off) and
 * `web_socket_auto_reply_to_close` (on from 2026-04-07, `web_socket_manual_reply_to_close` turns
 * it off) and `increase_websocket_message_size` (experimental: by flag only).
 */
export function webSocketFlagsOf(config: WranglerConfig): {
  standardBinaryType: boolean;
  pedanticWpt: boolean;
  reasonByteLimit: boolean;
  autoReplyToClose: boolean;
  enhancedErrors: boolean;
  largeMessages: boolean;
} {
  return {
    standardBinaryType: compatibilityFlagOn(config, "websocket_standard_binary_type"),
    pedanticWpt: compatibilityFlagOn(config, "pedantic_wpt"),
    reasonByteLimit: compatibilityFlagOn(config, "websocket_close_reason_byte_limit"),
    autoReplyToClose: compatibilityFlagOn(config, "web_socket_auto_reply_to_close"),
    enhancedErrors: enhancedErrorSerialization(config),
    largeMessages: compatibilityFlagOn(config, "increase_websocket_message_size"),
  };
}

/**
 * A project's `cloudflare:sockets` flags, as workerd reads them: `udp_ingress` (on from
 * compatibility date 2026-12-16, `no_udp_ingress` turns it off; workerd's `isUdpIngressEnabled`
 * also takes `experimental`), which gives a socket its `protocol` (cloudflare-sockets.ts).
 */
export function socketFlagsOf(config: WranglerConfig): { udpIngress: boolean } {
  const flags = compatibilityFlagsOf(config);
  return { udpIngress: flags.has("udp_ingress") || flags.has("experimental") };
}

/**
 * workerd fills `process.env` with the project's text `vars` under Node.js compatibility when
 * `nodejs_compat_populate_process_env` is on: by flag, or implied by `nodejs_compat` (not
 * `nodejs_compat_v2`) from compatibility date 2025-04-01, unless
 * `nodejs_compat_do_not_populate_process_env` is set. Frameworks read their settings there
 * (EmDash's `EMDASH_SITE_URL`, for one).
 */
export function populatesProcessEnv(config: WranglerConfig): boolean {
  return hasNodeCompat(config) && compatibilityFlagOn(config, "nodejs_compat_populate_process_env");
}

/**
 * workerd's `handle_cross_request_promise_resolution` (on from compatibility date 2024-10-14, off
 * with `no_handle_cross_request_promise_resolution`): a promise settled from another request runs
 * its continuations in the context that made it.
 */
export function handlesCrossRequestPromises(config: WranglerConfig): boolean {
  return compatibilityFlagOn(config, "handle_cross_request_promise_resolution");
}

/** The text `vars` of a project, as `process.env` holds them. */
export function processEnvOf(config: WranglerConfig): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(config.vars ?? {})) if (typeof v === "string") env[k] = v;
  return env;
}

/** The namespace of the cells an older CellB kept KV namespaces or queues in (celld's layout). */
type CelldNamespace = {
  idFromName(name: string): { toString(): string };
  getByName(name: string): {
    moveKv(namespace: string): Promise<number>;
    moveQueue(queue: string): Promise<number>;
  };
};

/**
 * KV entries and queued messages an older CellB kept in celld's layout move into workerd's
 * services the first time the project opens them (bindings/celld-migration.ts), row by row: each
 * moved row leaves the old cell, rows workerd cannot take stay there with a warning, and a move
 * that got through every row marks the cell moved, so no later open moves a row over what the
 * Worker wrote since. Until the move is done the bindings' calls wait; while it fails they fail
 * with the reason, and a later call tries again from the rows left (workerd-services.ts
 * `waitUntilDone`): no call reads a namespace or a queue half moved.
 *
 * - In a data directory the cells are this node's files, opened directly once the opener's `has`
 *   found one. Nothing is loaded when the store has no such cell.
 * - On a bucket (or an LTX store of this node's) they are the runtime's: a cell the store's own
 *   listing finds (`holds`: an open only to look would create it) is opened through the runtime,
 *   under the bucket's ownership, and its data moves inside it. Every node asks; the cell's one
 *   owner moves it, once (a call while it moves gets that move's outcome), and a node's call
 *   returns only once the move is done and durable. A store that can tell neither moves nothing.
 */
function migrateCelldData(
  host: ProjectHost,
  config: WranglerConfig,
  kv: ReturnType<NonNullable<ProjectBindings["kv"]>["workerdKv"]> | undefined,
  queues: ReturnType<NonNullable<ProjectBindings["queues"]>["workerdQueues"]> | undefined,
  cells: { kv?: CelldNamespace; queues?: CelldNamespace },
): void {
  const kvIds = kv ? (config.kv_namespaces ?? []).map((n) => n.id ?? n.binding) : [];
  const queueNames = queues
    ? [
        ...new Set([
          ...(config.queues?.producers ?? []).map((p) => p.queue),
          ...(config.queues?.consumers ?? []).flatMap((c) =>
            c.dead_letter_queue ? [c.queue, c.dead_letter_queue] : [c.queue],
          ),
        ]),
      ]
    : [];
  if (!kvIds.length && !queueNames.length) return;
  const log = host.log ?? console.warn;
  const holds = holdsOf(host);
  if (holds) {
    const kvCells = cells.kv;
    if (kv && kvCells && kvIds.length)
      kv.waitUntilDone(() =>
        moveCelldCells("KV namespace", kvIds, log, (id) => {
          const cellKey = `__KvNamespace/${kvCells.idFromName(`${id}/0`).toString()}`;
          return {
            cellKey,
            move: async () => {
              if (await holds(cellKey)) await kvCells.getByName(`${id}/0`).moveKv(id);
            },
          };
        }),
      );
    const queueCells = cells.queues;
    if (queues && queueCells && queueNames.length)
      queues.waitUntilDone(() =>
        moveCelldCells("queue", queueNames, log, (q) => {
          const cellKey = `__Queue/${queueCells.idFromName(q).toString()}`;
          return {
            cellKey,
            move: async () => {
              if (await holds(cellKey)) await queueCells.getByName(q).moveQueue(q);
            },
          };
        }),
      );
    return;
  }
  if (host.storage) return;
  const openSql = host.openSql;
  const has = openSql.has?.bind(openSql);
  if (!has) return;
  const files = host.files;
  const migration = () => import("../bindings/celld-migration.js");
  if (kv && kvIds.length)
    kv.waitUntilDone(async () => {
      const m = await migration();
      await moveCelldCells("KV namespace", kvIds, log, (id) => ({
        cellKey: m.celldKvCell(id),
        move: () => m.migrateCelldKv(openSql, files, id, kv.direct(id), { log }),
      }));
    });
  if (queues && queueNames.length)
    queues.waitUntilDone(async () => {
      const m = await migration();
      await moveCelldCells("queue", queueNames, log, (q) => ({
        cellKey: m.celldQueueCell(q),
        move: () => m.migrateCelldQueue(openSql, q, queues.direct(q), { log }),
      }));
    });
}

/**
 * Whether a cell of the runtime's store holds data, from the store's own listing (an open only
 * to look would create it): the bucket's (`CellStorage.holds`), else the opener's when it keeps
 * cells in an LTX store of this node's (`OpenCellSql.holds`). Undefined when it cannot tell.
 */
function holdsOf(host: ProjectHost): ((cellKey: string) => Promise<boolean>) | undefined {
  const storage = host.storage;
  if (storage) return storage.holds?.bind(storage);
  return host.openSql.holds?.bind(host.openSql);
}

/**
 * The bucket of a workerd cluster the runtime keeps its cells in (`workerdBucket`): where its
 * `bucket` services keep their objects, and the bucket an older CellB kept R2 objects in.
 */
function clusterServicesOf(host: ProjectHost) {
  const s = host.storage;
  if (s?.format !== "workerd" || !s.ownership || !s.services || !s.objects) return undefined;
  return { services: s.services, objects: s.objects };
}

/** The cells that move an older CellB's R2 objects into workerd's layout, one per R2 bucket. */
type R2Movers = { getByName(bucket: string): { moveR2(bucket: string): Promise<number> } };

/**
 * Moves the celld cell of each of `names` (`cellOf` names the cell and moves it when there is
 * one). A failure is tried twice more before the attempt fails, saying which data has not moved
 * in; a later attempt goes on from the rows still in the cell.
 */
async function moveCelldCells(
  what: string,
  names: readonly string[],
  log: (message: string) => void,
  cellOf: (name: string) => { cellKey: string; move: () => Promise<unknown> },
): Promise<void> {
  for (const name of names) {
    const { cellKey, move } = cellOf(name);
    for (let attempt = 1; ; attempt++) {
      try {
        await move();
        break;
      } catch (e) {
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
          continue;
        }
        const reason = e instanceof Error ? e.message : String(e);
        const message =
          `${what} "${name}": the data CellB kept in celld's layout (${cellKey}) has not moved ` +
          `into workerd's service yet, so the binding's calls fail; a later one tries again: ` +
          reason;
        log(`cellb: ${message}`);
        throw new Error(message, { cause: e });
      }
    }
  }
}

/**
 * A Worker Loader whose loaded code, when its `globalOutbound` is not set, reaches the internet
 * through `internet` (the project's own internet service, core/network.ts). Keeps the loader's
 * own methods (`warm`, `close`).
 */
function withInternet(load: ModuleLoader, internet: { fetch: typeof fetch }): ModuleLoader {
  const wrapped: ModuleLoader = (id, code, logs, signal, limits) =>
    load(
      id,
      code.globalOutbound === undefined ? { ...code, globalOutbound: internet } : code,
      logs,
      signal,
      limits,
    );
  return Object.assign(wrapped, load);
}
