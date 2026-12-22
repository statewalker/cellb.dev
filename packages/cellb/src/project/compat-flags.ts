/**
 * Compatibility flags that decide how a Worker's code runs, compiled from its compatibility date
 * and flags as workerd compiles them (compatibility-flags.ts, over the pinned workerd's table, so
 * dates, implied flags and disable flags follow workerd's compatibility-date.capnp): a project's
 * (wrangler.ts) or a Worker Loader's code's own. compatibility-flags.ts imports only the
 * generated table: the isolates' realms read these too.
 */
import { compileCompatibilityFlags } from "./compatibility-flags.js";

/** The compatibility date and flags of a Worker (a wrangler configuration, or WorkerCode's). */
export interface CompatConfig {
  compatibility_date?: string;
  compatibility_flags?: string[];
}

/** Whether the flag `enable` (its enable name) is on for `config`'s date and flags. */
export function compatFlagOn(config: CompatConfig, enable: string): boolean {
  return compileCompatibilityFlags(config.compatibility_date, config.compatibility_flags).has(
    enable,
  );
}

/**
 * workerd's `enhanced_error_serialization` (on from compatibility date 2026-04-21, off with
 * `legacy_error_serialization`): errors serialized with workerd's own encoding, which keeps more
 * error types, custom names and own properties, and drops the sender's stack across JS RPC
 * (core/error-serialization.ts); without it, V8's own error encoding.
 */
export function enhancedErrorSerialization(config: CompatConfig): boolean {
  return compatFlagOn(config, "enhanced_error_serialization");
}

/**
 * workerd's `nodejs_compat_v2` (jsg's `isNodeJsCompatEnabled`, features.h): the globals
 * `process`, `Buffer`, `global`, `setImmediate` and `clearImmediate`. On by flag, implied by
 * `nodejs_compat` from compatibility date 2024-09-23, on for any code from 2026-08-04; off with
 * `no_nodejs_compat_v2`.
 */
export function nodeCompatGlobals(config: CompatConfig): boolean {
  return compatFlagOn(config, "nodejs_compat_v2");
}

/**
 * workerd's Node.js compatibility for modules (node.h's `isNodeJsCompatEnabled`: `nodejs_compat`
 * or `nodejs_compat_v2` on): the `node:*` modules.
 */
export function nodeCompatModules(config: CompatConfig): boolean {
  return compatFlagOn(config, "nodejs_compat") || compatFlagOn(config, "nodejs_compat_v2");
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
 * workerd's `bind_asynclocalstorage_snapshot_to_request` (on from compatibility date 2025-06-16,
 * off with `do_not_bind_asynclocalstorage_snapshot_to-request`): a function
 * `AsyncLocalStorage.snapshot()` or `bind()` returns in a request, or an `AsyncResource` made in
 * one inside a store, throws when it runs in another (node-compat/request-bound-async-hooks.ts).
 */
export function bindsAsyncLocalStorageSnapshot(config: CompatConfig): boolean {
  return compatFlagOn(config, "bind_asynclocalstorage_snapshot_to_request");
}

/**
 * workerd's `cache_option_enabled` (on from compatibility date 2024-11-11, off with
 * `cache_option_disabled`): a RequestInit may give `cache`.
 */
export function cacheOptionEnabled(config: CompatConfig): boolean {
  return compatFlagOn(config, "cache_option_enabled");
}
