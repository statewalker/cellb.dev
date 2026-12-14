/**
 * The prepared code of loaded Workers on Node (statewalker/cellb.dev#463), by what it was prepared
 * from: preparing (each module analysed for its `import()`s and exports, then bundled by esbuild)
 * took ~30–60 ms a load, one load after another while an engine loads its Workers, for code that
 * is the same from one load, restart or process to the next.
 *
 * - In memory, always: a bounded number of entries per process.
 * - On disk, in `preparedCacheDir()`'s folder, when cellb runs from its published build (`dist/`),
 *   whose files never change: its version and files name the folder, so another build has its own.
 *   From the sources, which change file by file, nothing goes to disk.
 * - Code whose module text names this process's compiled wasm modules (`wasmModuleKey`) is never
 *   written to disk: another process numbers its modules its own way.
 *
 * The one place prepared code is kept: node-project.ts's loader asks it, never a file of its own.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
 * The disk folder of prepared code for the cellb whose bundled modules are `ownModules` (the files
 * prepared code inlines), at `version`; none when they are the sources (`.ts`).
 */
export function preparedCacheDir(
  ownModules: readonly string[],
  version: string,
): string | undefined {
  if (ownModules.some((f) => !f.endsWith(".js"))) return undefined;
  const hash = createHash("sha256").update(version);
  try {
    for (const f of ownModules) {
      const s = statSync(f);
      hash.update(`\0${f}\0${s.size}\0${s.mtimeMs}`);
    }
  } catch {
    return undefined;
  }
  return join(tmpdir(), "cellb-prepared", hash.digest("hex").slice(0, 32));
}

/** A cache of prepared code: `entries` in memory (most recently used kept), and `dir` on disk. */
export function preparedCache(options: { dir?: string; entries?: number }): PreparedCache {
  const limit = options.entries ?? 64;
  const memory = new Map<string, string>();
  let dir = options.dir;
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
      if (!place.disk || !dir) return undefined;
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
      if (!place.disk || !dir) return;
      try {
        mkdirSync(dir, { recursive: true });
        // Written whole, then renamed into place: a reader never sees part of it.
        const tmp = join(dir, `${key}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
        writeFileSync(tmp, source);
        renameSync(tmp, join(dir, `${key}.js`));
      } catch {
        dir = undefined; // a folder it cannot write: memory only from now on
      }
    },
  };
}
