import { Buffer } from "buffer";
import { process } from "./process.js";
import { type ProcessVersion, setProcessVersion } from "./process-version.js";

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
 * Makes the version this realm's `process` reports the project's (a site's modules read the
 * realm's, as `globalThis.process`): only CellB's own, never a host's real Node.js `process`.
 */
export function setRealmProcessVersion(version: ProcessVersion): void {
  if ((globalThis as Record<string, unknown>).process === process)
    setProcessVersion(process as unknown as Record<string, unknown>, version);
}
