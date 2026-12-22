/**
 * What a tab and a shard worker it starts agree on (`joinProjectShards` → `serveProjectShard`).
 * Its own module, with type-only imports, so that the tab side and the ServiceWorker do not
 * import the shard's runtime (browser-shards.ts → browser-host.ts and every binding) for two
 * constants.
 */
import type { BrowserBucket, BrowserProjectOptions } from "./browser-host.js";
import type { FragmentRoute } from "./fragment-routes.js";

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
  /** The addresses the Worker\'s fetch(), connect() and WebSocket may reach (public by default). */
  network?: BrowserProjectOptions["network"];
  /** The CDP browser endpoint behind the project\'s `browser` binding (Browser Run). */
  browser?: BrowserProjectOptions["browser"];
  bucket?: BrowserBucket;
  pool: string;
  /** Every shard's pool, for the format their data holds together (`shardPools`). */
  pools?: string[];
  /** The objects' storage format in every shard (`joinProjectShards`' `format`). */
  format?: "celld" | "workerd";
  filesDir: string;
  /** The Cache API's cache, every shard's in every tab (`browserProjectRuntime`'s `cacheDir`). */
  cacheDir?: string;
}

/**
 * The prefix of a fragment's storage in OPFS (its SQLite pool `fragments-<id>-shard-<n>` and files
 * directory `fragments-<id>-files-<n>`): a name on disk, not a URL. Unchanged, so the data the
 * earlier versions wrote is found again.
 */
export const FRAGMENTS_STORAGE = "fragments";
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
  /** The pool's name in the ServiceWorker's router: calls between shards go to `<internal>/<pool>/`. */
  pool: string;
  /**
   * The fragment whose Worker takes every page request, with its URL unchanged
   * (statewalker/cellb.dev#447). Without one, a page request answers 404.
   */
  ingress?: string;
  /**
   * The fragments' storage format: in workerd's, each shard's pool is laid out as `workerd serve
   * --data-dir` (statewalker/cellb.dev#274). Default: the one a fragment's shard pools hold
   * together, else workerd's.
   */
  format?: "celld" | "workerd";
  /** Fragments disabled in the tabs and loaded nowhere: the shard answers 503 for them. */
  disabled?: string[];
  /**
   * The route table (#192): where fragments this host does not serve are; a service binding to one
   * goes to that host's link endpoint over HTTP. Unlisted fragments are local.
   */
  routes?: Record<string, FragmentRoute>;
}

/** A fragment, as a shard worker of the fragment host loads it. */
export interface FragmentShardAdd {
  type: typeof FRAGMENT_ADD;
  id: string;
  config: BrowserProjectOptions["config"];
  code: BrowserProjectOptions["code"];
  assetFiles?: BrowserProjectOptions["assetFiles"];
  ai?: BrowserProjectOptions["ai"];
  /** The addresses the Worker\'s fetch(), connect() and WebSocket may reach (public by default). */
  network?: BrowserProjectOptions["network"];
  /** The CDP browser endpoint behind the project\'s `browser` binding (Browser Run). */
  browser?: BrowserProjectOptions["browser"];
}

/**
 * A tab tells the ServiceWorker its fragment table (#259): its pool's name in the router, its
 * ingress fragment, and the fragments it knows, enabled or disabled. `fragments: null`: the tab
 * leaves. The router answers a pool's request 404 when no tab knows its ingress and 503 when it is
 * disabled everywhere, itself, without waking a shard.
 */
export const FRAGMENT_TABLE = "cellb:fragment-table";
/** The ServiceWorker asks the tabs for their fragment tables (it started with none). */
export const NEED_FRAGMENT_TABLE = "cellb:need-fragment-table";

export type FragmentState = "enabled" | "disabled";

export interface FragmentTable {
  type: typeof FRAGMENT_TABLE;
  pool: string;
  ingress?: string;
  fragments: Record<string, FragmentState> | null;
}
