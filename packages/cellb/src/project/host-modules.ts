/**
 * What a bundler other than `bundleWorkerForBrowser` needs to build a Worker that runs in
 * cellb's browser realm (webrun-bundler in a browser, for one): the sources of the modules the
 * runtime provides, by specifier, and the module whose exports replace the Workers globals.
 *
 * - `cloudflare:workers`: the runtime's classes, and the project's `env`, `exports` and
 *   `waitUntil` (`globalThis.__cellsProjectScope`).
 * - `node:*` (nodejs_compat): cellb's polyfills, read from `globalThis.__cellsNodeModules`,
 *   which `browserProjectRuntime` sets; every name the polyfill exports is a named export.
 * - `cells:globals` (to inject): `Request`, `Response`, `WebSocketPair`… of the runtime.
 *
 * The bundle should lower `await` (AsyncLocalStorage follows promise continuations).
 */
import { nodeRegistryEntries } from "../node-compat/browser-registry.js";
import { PROJECT_WORKERS_MODULE_SHIM } from "./browser-modules.js";
import { TIMERS_MODULE_SOURCE } from "./scheduler.js";
import {
  SELF_GLOBAL_SOURCE,
  WORKERS_GLOBAL_NAMES,
  WRITABLE_GLOBALS_SOURCE,
} from "./workers-global-names.js";

export const NODE_MODULES_GLOBAL = "__cellsNodeModules";
export const CELLS_GLOBALS_MODULE = "cells:globals";

const IDENT = /^[A-Za-z_$][\w$]*$/;

function nodeModuleSource(spec: string): string | undefined {
  const name = spec.startsWith("node:") ? spec : `node:${spec}`;
  if (!Object.hasOwn(nodeRegistryEntries, name)) return undefined;
  const entry = nodeRegistryEntries[name] as Record<string, unknown>;
  const names = Object.keys(entry).filter((k) => k !== "default" && IDENT.test(k));
  const m = `globalThis.${NODE_MODULES_GLOBAL}[${JSON.stringify(name)}]`;
  return `const m = ${m}; export default m.default ?? m;${names.length ? ` export const { ${names.join(", ")} } = m;` : ""}`;
}

/** The source of a module the runtime provides, or `undefined`. */
export function cellbHostModule(spec: string): string | undefined {
  if (spec === "cloudflare:workers") return PROJECT_WORKERS_MODULE_SHIM;
  if (spec === CELLS_GLOBALS_MODULE)
    // The realm's own global through an alias: a bundle of this module bundled again (Node's
    // `bundleWorker`) reads `globalThis.<name>` as the substituted global (workersGlobalDefines),
    // which here would be this module's own export. Its timers read `globalThis.setTimeout` and
    // the others, which such a bundle reads as its project's own (`__cellbOwnGlobals`).
    return `const realm = globalThis; ${WORKERS_GLOBAL_NAMES.map((n) => `export const ${n} = realm.__cellsGlobals?.${n} ?? realm.${n};`).join(" ")} ${WRITABLE_GLOBALS_SOURCE} ${TIMERS_MODULE_SOURCE} ${SELF_GLOBAL_SOURCE}`;
  if (spec.startsWith("node:")) return nodeModuleSource(spec);
  return undefined;
}
