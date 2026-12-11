/**
 * What a tab and a shard worker it starts agree on (`joinProjectShards` → `serveProjectShard`).
 * Its own module, with type-only imports, so that the tab side and the ServiceWorker do not
 * import the shard's runtime (browser-shards.ts → browser-host.ts and every binding) for two
 * constants.
 */
import type { BrowserBucket, BrowserProjectOptions } from "./browser-host.js";
import type { AppRuntimeRoute, FragmentRoute } from "./fragment-routes.js";

/**
 * A shard of a project shared by the tabs of an origin (`joinProjectShards`): it serves through
 * the ServiceWorker's router (webrun-http-browser's `serveHttpInWorker`), which the tab attaches
 * it to, and reaches the other shards through it.
 */
export const TAB_INIT = "cellb:tab-shard";
/** The host calls between shards go to through the router: `http://cellb.internal/<project>/`. */
export const INTERNAL_ORIGIN = "http://cellb.internal";

/** What a shard worker shared by tabs is told: no peers, it reaches them through the router. */
export interface TabShardInit {
  type: typeof TAB_INIT;
  name: string;
  shard: number;
  shards: number;
  config: BrowserProjectOptions["config"];
  code: BrowserProjectOptions["code"];
  assetFiles?: BrowserProjectOptions["assetFiles"];
  /** The OpenAI-compatible endpoint behind the project's `ai` binding. */
  ai?: BrowserProjectOptions["ai"];
  /** The CDP browser endpoint behind the project\'s `browser` binding (Browser Run). */
  browser?: BrowserProjectOptions["browser"];
  bucket?: BrowserBucket;
  pool: string;
  filesDir: string;
}

/** The router's key of the fragment host's shard pool: `<basePath>fragments/<id>/…`. */
export const FRAGMENTS_KEY = "fragments";
/**
 * The path app runtimes are reached under (statewalker/cellb.dev#443):
 * `<basePath>runtimes/<user>/<name>/…` goes to the fragment host's shard pool too, so no project
 * of the router may be named so.
 */
export const RUNTIMES_KEY = "runtimes";
/** A shard worker of the fragment host is started (`joinFragmentShards` → `serveFragmentShard`). */
export const FRAGMENT_SHARD_INIT = "cellb:fragment-shard";
/** A fragment is loaded into a shard worker of the fragment host. */
export const FRAGMENT_ADD = "cellb:fragment-add";
/** A fragment leaves a shard worker of the fragment host (its data kept, unless `withData`). */
export const FRAGMENT_REMOVE = "cellb:fragment-remove";

/** A fragment leaving a shard worker: with `withData`, its pools there are deleted too. */
export interface FragmentShardRemove {
  type: typeof FRAGMENT_REMOVE;
  id: string;
  withData?: boolean;
  /**
   * It leaves because it was disabled (statewalker/cellb.dev#362): until it is added again, the
   * shard answers a page's request for it 503, as the router does, not 404.
   */
  disabled?: boolean;
}

/**
 * A fragment's cells read from (`FRAGMENT_EXPORT`) or written into (`FRAGMENT_IMPORT`) every
 * shard's pool, by a worker that runs none of them (statewalker/cellb.dev#261): only while no
 * shard has the fragment loaded, so its pools are free.
 */
export const FRAGMENT_EXPORT = "cellb:fragment-export";
export const FRAGMENT_IMPORT = "cellb:fragment-import";

export interface FragmentPoolsExport {
  type: typeof FRAGMENT_EXPORT;
  id: string;
  shards: number;
}

export interface FragmentPoolsImport {
  type: typeof FRAGMENT_IMPORT;
  id: string;
  shards: number;
  /** `[file name, bytes]`, as `FRAGMENT_EXPORT` gives them, or a Node data directory's. */
  files: [string, Uint8Array][];
  overwrite?: boolean;
}

/** What a shard worker of the fragment host is told when it starts. */
export interface FragmentShardInit {
  type: typeof FRAGMENT_SHARD_INIT;
  shard: number;
  shards: number;
  /**
   * The path page requests for fragments start with (`<basePath>fragments/`): `<prefix><id>/<path>`
   * reaches fragment `id`'s fragment DO at `/<path>`.
   */
  prefix: string;
  /** Fragments disabled in the tabs and loaded nowhere: the shard answers 503 for them. */
  disabled?: string[];
  /**
   * The route table (#192): where fragments this host does not serve are; a service binding to one
   * goes there over HTTP. Unlisted fragments are local.
   */
  routes?: Record<string, FragmentRoute>;
  /** The origin of the HTTPeers gateway serving `/peers/{peerId}/…`, for `peer:` routes. */
  peers?: string;
  /**
   * The app-runtime class (statewalker/cellb.dev#443), and the path page requests for app
   * runtimes start with (`<basePath>runtimes/`): `<runtimesPrefix><user>/<name>/<path>` reaches
   * `idFromName("<user>/<name>")` of that class at `/<path>`.
   */
  appRuntime?: AppRuntimeRoute;
  runtimesPrefix?: string;
}

/** A fragment, as a shard worker of the fragment host loads it. */
export interface FragmentShardAdd {
  type: typeof FRAGMENT_ADD;
  id: string;
  config: BrowserProjectOptions["config"];
  code: BrowserProjectOptions["code"];
  assetFiles?: BrowserProjectOptions["assetFiles"];
  ai?: BrowserProjectOptions["ai"];
  /** The CDP browser endpoint behind the project\'s `browser` binding (Browser Run). */
  browser?: BrowserProjectOptions["browser"];
  /** The Durable Object binding of its fragment DO (default: FRAGMENT, or the only one). */
  entry?: string;
}

/**
 * A tab tells the ServiceWorker its fragment table (#259): the fragments it knows, enabled or
 * disabled, and the peer id this origin answers to. `fragments: null`: the tab leaves. The router
 * answers 404 for a fragment no tab knows and 503 for one that is disabled everywhere, itself,
 * without waking a shard; `<basePath>peers/<peerId>/…` is served as `<basePath>…`.
 */
export const FRAGMENT_TABLE = "cellb:fragment-table";
/** The ServiceWorker asks the tabs for their fragment tables (it started with none). */
export const NEED_FRAGMENT_TABLE = "cellb:need-fragment-table";

export type FragmentState = "enabled" | "disabled";

export interface FragmentTable {
  type: typeof FRAGMENT_TABLE;
  fragments: Record<string, FragmentState> | null;
  /** This origin's own peer id: `/peers/<peerId>/…` is `/…`. */
  peerId?: string;
}
