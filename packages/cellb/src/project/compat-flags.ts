/**
 * Compatibility flags that decide how a Worker's code runs, read from its compatibility date and
 * flags as workerd reads them (compatibility-date.capnp): a project's (wrangler.ts) or a Worker
 * Loader's code's own. No imports: the isolates' realms read them too.
 */

/** The compatibility date and flags of a Worker (a wrangler configuration, or WorkerCode's). */
export interface CompatConfig {
  compatibility_date?: string;
  compatibility_flags?: string[];
}

/**
 * workerd's `enhanced_error_serialization` (on from compatibility date 2026-04-21, off with
 * `legacy_error_serialization`): errors serialized with workerd's own encoding, which keeps more
 * error types, custom names and own properties, and drops the sender's stack across JS RPC
 * (core/error-serialization.ts); without it, V8's own error encoding.
 */
export function enhancedErrorSerialization(config: CompatConfig): boolean {
  const flags = config.compatibility_flags ?? [];
  if (flags.includes("legacy_error_serialization")) return false;
  if (flags.includes("enhanced_error_serialization")) return true;
  return (config.compatibility_date ?? "") >= "2026-04-21";
}

/**
 * workerd's `nodejs_compat_v2` for code with `config`'s date and flags (a Worker Loader's code):
 * the globals `process`, `Buffer`, `global`, `setImmediate` and `clearImmediate`. On with the
 * `nodejs_compat_v2` flag, with `nodejs_compat` from compatibility date 2024-09-23, and for any
 * code from 2026-08-04; off with `no_nodejs_compat_v2` (compatibility-date.capnp).
 */
export function nodeCompatGlobals(config: CompatConfig): boolean {
  const flags = config.compatibility_flags ?? [];
  const date = config.compatibility_date ?? "";
  if (flags.includes("no_nodejs_compat_v2")) return false;
  if (flags.includes("nodejs_compat_v2") || date >= "2026-08-04") return true;
  return nodeCompatModules(config) && date >= "2024-09-23";
}

/**
 * workerd's `nodejs_compat` for code with `config`'s date and flags (a Worker Loader's code): the
 * `node:*` modules. On with the `nodejs_compat` flag, and for any code from compatibility date
 * 2026-08-04; off with `no_nodejs_compat`; `nodejs_compat_v2` implies it.
 */
export function nodeCompatModules(config: CompatConfig): boolean {
  const flags = config.compatibility_flags ?? [];
  if (flags.includes("nodejs_compat_v2")) return true;
  if (flags.includes("no_nodejs_compat")) return false;
  return flags.includes("nodejs_compat") || (config.compatibility_date ?? "") >= "2026-08-04";
}

/** The globals nodejs_compat_v2 adds: code without it has none of them (nodeCompatGlobals). */
export const NODE_COMPAT_GLOBALS = [
  "process",
  "Buffer",
  "global",
  "setImmediate",
  "clearImmediate",
] as const;

/**
 * workerd's `cache_option_enabled` (on from compatibility date 2024-11-11, off with
 * `cache_option_disabled`): a RequestInit may give `cache`.
 */
export function cacheOptionEnabled(config: CompatConfig): boolean {
  const flags = config.compatibility_flags ?? [];
  if (flags.includes("cache_option_disabled")) return false;
  if (flags.includes("cache_option_enabled")) return true;
  return (config.compatibility_date ?? "") >= "2024-11-11";
}
