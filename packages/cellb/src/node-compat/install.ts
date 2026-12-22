import { Buffer } from "buffer";
import { process } from "./process.js";

/**
 * nodejs_compat also exposes `Buffer` and `process` on `globalThis` (as workerd/celld do).
 * Call in the realm that runs the Worker code (a browser worker), before importing it.
 */
export function installNodeGlobals(): void {
  const g = globalThis as Record<string, unknown>;
  g.Buffer ??= Buffer;
  g.process ??= process;
}

/**
 * The same `Buffer` and `process`, not installed: for code that reads them as globals of its own
 * in a realm whose globals are another Worker's (a site's loaded Worker, site-loader.ts).
 */
export function nodeGlobalValues(): { Buffer: typeof Buffer; process: typeof process } {
  return { Buffer, process };
}
