/**
 * The prepared code of loaded Workers on Node (statewalker/cellb.dev#463), by what it was prepared
 * from: preparing (each module analysed for its `import()`s and exports, then bundled by esbuild)
 * took ~30–60 ms a load, one load after another while an engine loads its Workers, for code that
 * is the same from one load, restart or process to the next.
 *
 * - In memory, always: a bounded number of entries per process.
 * - On disk, in `preparedCacheDir()`'s folder, when cellb runs from its published build (`dist/`):
 *   the build's id (`BUILD_ID`, a hash of its files) names the folder, so another build has its
 *   own. It is in the user's own cache home, created for the user alone and checked before use
 *   (ownFolder): the code there runs. From the sources, which have no build id, nothing goes to
 *   disk.
 * - Code whose module text names this process's compiled wasm modules (`wasmModuleKey`) is never
 *   written to disk: another process numbers its modules its own way.
 *
 * The one place prepared code is kept: node-project.ts's loader asks it, never a file of its own.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** How a prepared entry may be kept: `disk: false` for code that only this process can run. */
export type PreparedPlace = { disk: boolean };

export type PreparedCache = {
  get(key: string, place: PreparedPlace): string | undefined;
  put(key: string, source: string, place: PreparedPlace): void;
};

/** What prepared-code caching did in this process: prepared afresh, or taken from a cache. */
const stats = { prepared: 0, cached: 0 };
export const preparedStats = () => ({ ...stats });
/** Counts one load's preparation: `fresh` when it was prepared, not taken from a cache. */
export const countPrepared = (fresh: boolean) => void stats[fresh ? "prepared" : "cached"]++;

/** The key of code prepared from `modules` (by name, each as ES module text) with `mainModule`. */
export function preparedCacheKey(mainModule: string, modules: Record<string, string>): string {
  const hash = createHash("sha256").update(`${mainModule.length}:${mainModule}`);
  for (const name of Object.keys(modules).sort()) {
    const text = modules[name];
    hash.update(`\0${name.length}:${name}${text.length}:${text}`);
  }
  return hash.digest("hex");
}

/**
 * Where the published build `buildId` (dist/version.js's `BUILD_ID`) keeps prepared code: under
 * the user's own cache home (`$XDG_CACHE_HOME`, or `~/.cache`), never a shared folder, since what
 * is there runs as this user. None for the sources, which have no build id.
 */
export function preparedCacheDir(
  buildId: string,
  env: Record<string, string | undefined> = process.env,
): { base: string; dir: string } | undefined {
  if (!buildId) return undefined;
  const base = env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return { base, dir: join(base, "cellb", "prepared", buildId) };
}

/**
 * Creates the folders from `base` (exclusive) to `dir` for this user alone (0700), and checks each
 * one: a real folder (not a symbolic link) of this user that no other can write to. False when one
 * is not: what another user could put there would run as this one.
 */
function ownFolder(base: string, dir: string): boolean {
  const levels: string[] = [];
  for (let d = dir; d !== base; d = dirname(d)) {
    if (dirname(d) === d) return false; // `dir` is not inside `base`
    levels.unshift(d);
  }
  const uid = process.getuid?.();
  try {
    // The cache home is the user's own (not checked); a fresh container may not have it yet.
    mkdirSync(base, { recursive: true, mode: 0o700 });
    for (const level of levels) {
      try {
        mkdirSync(level, { mode: 0o700 });
      } catch (err) {
        if ((err as { code?: string }).code !== "EEXIST") throw err;
      }
      const s = lstatSync(level);
      if (!s.isDirectory()) return false;
      if (uid !== undefined && (s.uid !== uid || (s.mode & 0o022) !== 0)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** A cache of prepared code: `entries` in memory (most recently used kept), and `dir` on disk. */
export function preparedCache(options: {
  /** The user's cache home: the folders below it, to `dir`, are created and checked (ownFolder). */
  base?: string;
  dir?: string;
  entries?: number;
}): PreparedCache {
  const limit = options.entries ?? 64;
  const memory = new Map<string, string>();
  // Checked once, on first use: a folder that is not this user's alone is never read or written.
  let checked = false;
  let disk: string | undefined;
  const folder = () => {
    if (!checked) {
      checked = true;
      const { base, dir } = options;
      if (base !== undefined && dir !== undefined && ownFolder(base, dir)) disk = dir;
    }
    return disk;
  };
  const remember = (key: string, source: string) => {
    memory.delete(key);
    memory.set(key, source);
    if (memory.size > limit) memory.delete(memory.keys().next().value as string);
  };
  return {
    get(key, place) {
      const kept = memory.get(key);
      if (kept !== undefined) {
        remember(key, kept);
        return kept;
      }
      const dir = place.disk ? folder() : undefined;
      if (!dir) return undefined;
      try {
        const source = readFileSync(join(dir, `${key}.js`), "utf8");
        remember(key, source);
        return source;
      } catch {
        return undefined;
      }
    },
    put(key, source, place) {
      remember(key, source);
      const dir = place.disk ? folder() : undefined;
      if (!dir) return;
      try {
        // Written whole, then renamed into place: a reader never sees part of it.
        const tmp = join(dir, `${key}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
        writeFileSync(tmp, source);
        renameSync(tmp, join(dir, `${key}.js`));
      } catch {
        disk = undefined; // a folder it cannot write: memory only from now on
      }
    },
  };
}
