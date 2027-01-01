/**
 * The folder `cellb build` writes, and what `loadProject` reads, on both platforms:
 *
 *   wrangler.json   the project's configuration (`main` → "worker.js", `assets.directory` → "assets")
 *   worker.js       `main` bundled for a browser realm (bundleWorkerForBrowser), if there is a `main`
 *   assets/…        the files of `assets.directory`, as they are
 *   cellb.json      this manifest: the format, the asset paths (a static host cannot list a folder)
 *                   and each asset's modification time in the sources (a copy's is another)
 *
 * Platform-neutral: it reads through a `ProjectReader` (Node's fs, `fetch` of a URL, a FilesApi).
 */

import type { FilesApi } from "@statewalker/webrun-files";
import type { AssetFile, AssetFiles } from "../bindings/assets.js";
import type { BrowserRunOptions } from "../bindings/browser-run.js";
import type { WorkersAiOptions } from "../bindings/workers-ai.js";
import type { ContainerEngine } from "../container.js";
import type { AccessOptions } from "../core/access.js";
import type { NetworkOptions } from "../core/network.js";
import type { CellRuntime } from "../core/runtime.js";
import { parseJsonc } from "./jsonc.js";
import type { ServiceResolver } from "./service-bindings.js";
import type { WranglerConfig } from "./wrangler.js";

/** The manifest's file name in a built folder. */
export const BUILD_MANIFEST = "cellb.json";
/** The format a built folder declares in its manifest. */
export const BUILD_FORMAT = "cellb-build/1";
/** The bundled `main` in a built folder. */
export const BUILT_WORKER = "worker.js";
/** The assets directory in a built folder. */
export const BUILT_ASSETS = "assets";

export interface BuildManifest {
  format: typeof BUILD_FORMAT;
  /** `worker.js`, or null for a project without `main` (assets only). */
  main: string | null;
  /** The asset files, as paths under `assets/` ("/index.html", "/css/site.css"). */
  assets: string[];
  /**
   * Each asset's modification time in the project's sources, in ns since the epoch, as a decimal
   * string (`{ "/index.html": "1767225600000000000" }`): the time `workerd serve` hashes into the
   * asset's ETag. A loaded folder's assets take it whatever reads them, not the copy's own time
   * (a static host's, or none over HTTP). Builds made before it have none: their assets take the
   * reader's time, or, where it has none, the SHA-256 of their bytes as their ETag.
   */
  modified?: Record<string, string>;
}

/** A built project in memory: what `browserProjectRuntime` takes. */
export interface BuiltProject {
  config: WranglerConfig;
  /** `main` bundled for a browser realm, or null. */
  code: string | null;
  assets: AssetFiles;
}

/** Reads the files of a project folder, wherever it lives; `undefined` for a missing file. */
export interface ProjectReader {
  bytes(path: string): Promise<Uint8Array | undefined>;
  /** The files under `dir`, as paths relative to it ("/a/b.html"); only where the source can list. */
  list?(dir: string): Promise<string[]>;
  /** A file's modification time in ns since the epoch; only where the source keeps one. */
  modified?(path: string): Promise<bigint | undefined>;
}

/**
 * An asset as `reader` gives it: its bytes, with its mtime: `modified` where it is known
 * otherwise (a build's, from the sources), else the reader's when it has one.
 */
export async function readAsset(
  reader: ProjectReader,
  path: string,
  modified?: bigint,
): Promise<AssetFile | undefined> {
  const bytes = await reader.bytes(path);
  if (!bytes) return undefined;
  modified ??= await reader.modified?.(path);
  return modified === undefined ? bytes : { bytes, modified };
}

/** Where `loadProject` finds a project. */
export type ProjectSource =
  /** Node: a folder with wrangler.json(c), built or not; browser: the URL of a `cellb build` folder. */
  | string
  | URL
  /** Any FilesApi holding either kind of folder at its root. */
  | FilesApi;

/** Options of `loadProject`, the same on Node and in browsers. */
export interface LoadProjectOptions<Bucket = unknown> {
  /**
   * Where cells keep their data. Node: a directory (SQLite files and the project's files under
   * it; default: memory). Browser: an OPFS name, the pool (`<data>`) and the files directory
   * (`<data>-files`) (default: the project's `name`).
   */
  data?: string;
  /** A fleet bucket: a `BrowserBucket` in browsers, a `CellStorage` on Node. */
  bucket?: Bucket;
  /**
   * The objects' storage format: workerd's or celld's, deprecated (its ids and tables; with a
   * bucket, its cluster layout). A Node `bucket` (a CellStorage) carries its own. Default: the
   * one the data (`data`, a browser's bucket) is in already: data CellB kept in celld's format
   * (CellB 0.30's default) stays in it, with a deprecation warning through `log`, until it can
   * be converted (statewalker/cellb.dev#326); `format: "celld"` keeps it without the warning.
   * Else `CELLB_STORAGE_FORMAT` (Node), else workerd's.
   */
  format?: "celld" | "workerd";
  /** The OpenAI-compatible endpoint behind the project's `ai` binding (Workers AI). */
  ai?: WorkersAiOptions;
  /** The CDP browser endpoint behind the project's `browser` binding (Browser Run): Kitesurf's. */
  browser?: BrowserRunOptions;
  /** Browser only: an initialized SQLite WASM module (default: loads `@sqlite.org/sqlite-wasm`). */
  sqlite3?: unknown;
  /** The container engine for the project's `containers` (e.g. Wasmer, from @statewalker/cellb-containers). */
  containers?: ContainerEngine;
  /**
   * Where the projects its `services` to other scripts name run, asked per call (a fragment host
   * gives it, #192); without it such bindings are reported unsupported.
   */
  services?: ServiceResolver;
  /**
   * The name other projects reach this one by (a fragment's id): their Durable Objects store its
   * stubs under it (#651). Default: the configuration's `name`.
   */
  serviceName?: string;
  /**
   * Hibernate the project's Durable Objects once idle this long (ms): the instance goes, its
   * storage, alarms and hibernatable WebSockets stay, and the next event constructs it again.
   * Default `DEFAULT_HIBERNATE_AFTER_MS` (10 s, as workerd); `false` keeps objects in memory.
   */
  hibernateAfterMs?: number | false;
  /**
   * On `close()`, how long (ms) events still running and `waitUntil` work may take to finish
   * (`CellRuntimeOptions.closeGraceMs`, default 2 s); an embedder emulating a workerd restart
   * gives a short one (#459).
   */
  closeGraceMs?: number;
  /**
   * The addresses Worker code's global `fetch()`, `connect()` and `new WebSocket(url)` may reach:
   * workerd's internet service (`network = (allow = […], deny = […])`). Default `{ allow:
   * ["public"] }`, as `workerd serve` with a wrangler configuration: loopback and private
   * addresses (127.0.0.1, 10.0.0.5, `localhost`) are refused. `{ allow: ["public", "private"] }`
   * (`PRIVATE_NETWORK`) reaches them too. A host's option only: the project's configuration
   * cannot open it. Bindings and CellB's own traffic are not filtered.
   */
  network?: NetworkOptions;
  /**
   * Cloudflare Access, which fills the Worker's `ctx.access`: `{ team, aud }` for a host real
   * Access stands in front of (each request needs Access's JWT, checked here, else 403), or
   * `"dev"` for the identity the project's `access.dev` invents, as `wrangler dev`. A host's
   * option only. Default: none, and `ctx.access` is undefined.
   */
  access?: AccessOptions;
  /**
   * The host's own log: what `workerd serve` prints about the config (the assets service's
   * warnings about `_redirects` and `_headers`), and CellB's (data kept in celld's deprecated
   * format), never the Worker's console. Default: stderr on Node, `console.warn` in a browser.
   */
  log?: (message: string) => void;
}

/** A running project. */
export interface LoadedProject {
  config: WranglerConfig;
  runtime: CellRuntime;
  /** Configuration entries cellb does not run (reported, not silently ignored). */
  unsupported: string[];
  /** What CellB runs differently from workerd for this project (`ProjectRuntime.warnings`). */
  warnings: string[];
  /** A request to the project, as its Worker (and assets) answer it. */
  fetch(req: Request): Promise<Response>;
  /**
   * In a browser (an OPFS pool): the cells' databases as `[file name, bytes]`, named as
   * `nodeSqliteOpener(dir)` names them, so that a data directory on Node (`loadProject(dir,
   * { data })`) starts where this browser's cells are. CellB's own databases (`__cellb_*`) are
   * included; R2 objects are not. Empty with a bucket (it holds the cells); not defined on Node.
   */
  exportCells?(): Promise<[string, Uint8Array][]>;
  close(): Promise<void>;
}

const decoder = new TextDecoder();

/** Reads JSON (or JSONC) at `path`, or undefined when the file is missing. */
export async function readJson<T>(reader: ProjectReader, path: string): Promise<T | undefined> {
  const bytes = await reader.bytes(path);
  return bytes ? (parseJsonc(decoder.decode(bytes)) as T) : undefined;
}

/** The manifest of a built folder, or undefined when the folder is not one. */
export async function readBuildManifest(reader: ProjectReader): Promise<BuildManifest | undefined> {
  const manifest = await readJson<BuildManifest>(reader, BUILD_MANIFEST);
  if (!manifest) return undefined;
  if (manifest.format !== BUILD_FORMAT)
    throw new Error(`${BUILD_MANIFEST}: unknown format ${JSON.stringify(manifest.format)}`);
  const { modified } = manifest;
  if (modified !== undefined) {
    if (typeof modified !== "object" || modified === null || Array.isArray(modified))
      throw new Error(`${BUILD_MANIFEST}: modified is not an object of times`);
    for (const [path, time] of Object.entries(modified))
      if (typeof time !== "string" || !/^-?\d+$/.test(time))
        throw new Error(
          `${BUILD_MANIFEST}: modified[${JSON.stringify(path)}] is not a time in ns: ${JSON.stringify(time)}`,
        );
  }
  return manifest;
}

/** Reads a `cellb build` folder: its configuration, its bundled `main` and its assets. */
export async function readBuiltProject(
  reader: ProjectReader,
  manifest?: BuildManifest,
): Promise<BuiltProject> {
  manifest ??= await readBuildManifest(reader);
  if (!manifest) throw new Error(`no ${BUILD_MANIFEST}: not a folder written by \`cellb build\``);
  const config = await readJson<WranglerConfig>(reader, "wrangler.json");
  if (!config) throw new Error("no wrangler.json in the built folder");
  let code: string | null = null;
  if (manifest.main) {
    const bytes = await reader.bytes(manifest.main);
    if (!bytes) throw new Error(`${manifest.main} is missing from the built folder`);
    code = decoder.decode(bytes);
  }
  const assets: AssetFiles = new Map();
  await Promise.all(
    manifest.assets.map(async (p) => {
      const path = `${BUILT_ASSETS}${p}`;
      // Its time in the sources (workerd serve's ETag hashes it) before the copy's own.
      const time = manifest.modified?.[p];
      const file = await readAsset(reader, path, time === undefined ? undefined : BigInt(time));
      if (!file) throw new Error(`${path} is missing from the built folder`);
      assets.set(p, file);
    }),
  );
  return { config, code, assets };
}

/** A reader over a FilesApi, rooted at `root` ("/" by default). */
export function filesApiReader(files: FilesApi, root = "/"): ProjectReader {
  const base = root.endsWith("/") ? root : `${root}/`;
  const at = (p: string) => `${base}${p.replace(/^\/+/, "")}`;
  return {
    async bytes(path) {
      const full = at(path);
      const stats = await files.stats(full);
      if (!stats || stats.kind !== "file") return undefined;
      const chunks: Uint8Array[] = [];
      for await (const c of files.read(full)) chunks.push(c);
      return concat(chunks);
    },
    async modified(path) {
      const stats = await files.stats(at(path));
      // FilesApi times are milliseconds.
      return stats?.kind === "file" && Number.isFinite(stats.lastModified)
        ? BigInt(Math.trunc(stats.lastModified)) * 1_000_000n
        : undefined;
    },
    async list(dir) {
      const full = at(dir).replace(/\/+$/, "");
      const out: string[] = [];
      for await (const e of files.list(full, { recursive: true }))
        if (e.kind === "file") out.push(e.path.slice(full.length));
      return out;
    },
  };
}

/** A reader over HTTP: files of the folder at `base` (a URL ending in "/"). */
export function urlReader(base: URL, fetchFn: typeof fetch = fetch): ProjectReader {
  return {
    async bytes(path) {
      const res = await fetchFn(new URL(path.replace(/^\/+/, ""), base));
      if (res.status === 404) {
        await res.body?.cancel();
        return undefined;
      }
      if (!res.ok) throw new Error(`GET ${new URL(path, base)}: ${res.status} ${res.statusText}`);
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}

/** Whether `v` is a FilesApi (a source given as files rather than a path or URL). */
export function isFilesApi(v: unknown): v is FilesApi {
  return (
    typeof v === "object" &&
    v !== null &&
    !(v instanceof URL) &&
    typeof (v as FilesApi).read === "function" &&
    typeof (v as FilesApi).list === "function" &&
    typeof (v as FilesApi).stats === "function"
  );
}

/** A built project's configuration as `wrangler.json` holds it: `main` and assets renamed. */
export function builtConfig(config: WranglerConfig): WranglerConfig {
  const out: WranglerConfig = { ...config };
  if (config.main) out.main = BUILT_WORKER;
  if (config.assets) out.assets = { ...config.assets, directory: BUILT_ASSETS };
  return out;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
