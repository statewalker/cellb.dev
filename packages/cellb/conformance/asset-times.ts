/**
 * The modification time every asset of a conformance project has, on `workerd serve`
 * (record-workerd-serve.ts sets it on its copy) and on CellB (Node and Chromium targets): an
 * asset's ETag is workerd's `<hash of path>-<size>-<mtime ns>`, so with one time on both sides
 * the recordings compare ETags exactly, whatever times a checkout gave the files.
 */
import { readdirSync, statSync, utimesSync } from "node:fs";
import { join, resolve } from "node:path";
import { readAssetDirectory } from "../src/project/node-project.js";

/** 2026-01-01T00:00:00Z, in seconds and in nanoseconds. */
export const ASSET_MTIME_S = 1_767_225_600;
export const ASSET_MTIME_NS = BigInt(ASSET_MTIME_S) * 1_000_000_000n;

/** A project's assets as CellB loads them, each with the fixed mtime. */
export function fixedTimeAssets(projectDir: string, directory: string) {
  const files = readAssetDirectory(resolve(projectDir, directory));
  for (const f of files.values()) f.modified = ASSET_MTIME_NS;
  return files;
}

/** Gives every file under `dir` the fixed mtime (a copy of a project, for workerd serve). */
export function setFixedTimes(dir: string) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) setFixedTimes(full);
    else utimesSync(full, ASSET_MTIME_S, ASSET_MTIME_S);
  }
}
