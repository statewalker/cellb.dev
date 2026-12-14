/**
 * The entry module of the worker threads that run loaded Workers on Node (isolate/node-entry.ts),
 * as one bundled ES module (statewalker/cellb.dev#463). The published package ships it, built by
 * `scripts/build.mjs` beside the isolate's modules, so a process starts its isolates without
 * running esbuild first; from the sources, it is bundled once per process into a temporary file.
 * The one definition of its file name and of how it is bundled.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { ownModule } from "./own-module.js";

/** The bundled entry's file name, in the isolate's folder of the published package. */
export const ISOLATE_ENTRY_BUNDLE = "node-entry.bundle.mjs";

/** The bundled entry in `isolateDir` (the package build's), or none (the sources). */
export function prebuiltIsolateEntry(isolateDir: string): string | undefined {
  const file = join(isolateDir, ISOLATE_ENTRY_BUNDLE);
  return existsSync(file) ? file : undefined;
}

/** Bundles the isolate's Node entry (the `.js` of a build, or the sources) into `outfile`. */
export async function bundleIsolateEntry(outfile: string): Promise<void> {
  await build({
    entryPoints: [ownModule(import.meta.dirname, "../isolate/node-entry")],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    logLevel: "silent",
  });
}
