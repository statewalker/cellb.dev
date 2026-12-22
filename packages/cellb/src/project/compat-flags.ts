/**
 * Compatibility flags that decide how a Worker's code runs, compiled from its compatibility date
 * and flags as workerd compiles them (compatibility-flags.ts, over the pinned workerd's table, so
 * dates, implied flags and disable flags follow workerd's compatibility-date.capnp): a project's
 * (wrangler.ts) or a Worker Loader's code's own. compatibility-flags.ts imports only the
 * generated table: the isolates' realms read these too.
 */
import { type ProcessVersion, workerdProcessVersion } from "../node-compat/process-version.js";
import { type RedirectPolicy, redirectPolicyOf } from "../ws/workers-fetch.js";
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

/**
 * The Node.js modules code gets for its date and flags: every `node:*` one with Node.js
 * compatibility (`all`: nodeCompatModules), `node:async_hooks` alone with `nodejs_als`
 * (`async_hooks`), else none, as on workerd.
 */
export function nodeModulesOf(config: CompatConfig): "all" | "async_hooks" | "none" {
  if (nodeCompatModules(config)) return "all";
  return compatFlagOn(config, "nodejs_als") ? "async_hooks" : "none";
}

/**
 * workerd's `spec_compliant_dispatch_exceptions` (on from compatibility date 2026-09-15, off with
 * `no_spec_compliant_dispatch_exceptions`): an event listener's exception is reported and the
 * other listeners still run (`report`), else it ends the dispatch and propagates (`propagate`;
 * core/dispatch-exceptions.ts).
 */
export function dispatchExceptionPolicyOf(config: CompatConfig): "report" | "propagate" {
  return compatFlagOn(config, "spec_compliant_dispatch_exceptions") ? "report" : "propagate";
}

/**
 * The Node.js version workerd's `process` reports for `config` (node-compat/process-version.ts):
 * none before `enable_nodejs_process_v2` (implied by nodejs_compat from 2025-09-15), else 22.23.4,
 * or 24.22.2 with `nodejs_process_version_24` (on from 2026-11-24).
 */
export function processVersionOf(config: CompatConfig): ProcessVersion {
  const flags = compileCompatibilityFlags(config.compatibility_date, config.compatibility_flags);
  return workerdProcessVersion(
    flags.has("enable_nodejs_process_v2"),
    flags.has("nodejs_process_version_24"),
  );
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

/**
 * The compatibility flags a Worker's `Request`, `Response`, `fetch()` and Fetchers read (a
 * project's, wrangler.ts's `redirectsOf`, or a Worker Loader's code's own), as workerd compiles
 * its date and flags: the redirect flags (`redirectPolicyOf`: `fetch_redirect_error`,
 * `strip_authorization_on_cross_origin_redirect`), and those it reads methods, cache modes and
 * bodies by (statewalker/cellb.dev#274): `upper_case_all_http_methods` (on from 2024-10-14),
 * `cache_option_enabled` (2024-11-11, `cacheOptionEnabled`), `cache_no_cache_enabled` (implied by
 * it from 2025-08-07), `cache_reload_enabled` (experimental), `cache_option_preserves_cache_control`
 * (2026-11-17), `fetch_iterable_type_support` (2026-02-19) and
 * `fetch_iterable_type_support_override_adjustment` (implied by it from 2026-01-15).
 */
export function requestPolicyOf(config: CompatConfig): RedirectPolicy {
  const flags = compileCompatibilityFlags(config.compatibility_date, config.compatibility_flags);
  const on = (flag: string) => flags.has(flag);
  return {
    ...redirectPolicyOf(config.compatibility_date, config.compatibility_flags),
    upperCaseMethods: on("upper_case_all_http_methods"),
    cacheOption: on("cache_option_enabled"),
    cacheNoCache: on("cache_no_cache_enabled"),
    cacheReload: on("cache_reload_enabled"),
    cacheControlPreserved: on("cache_option_preserves_cache_control"),
    iterableBodies: on("fetch_iterable_type_support"),
    iterableOverride: on("fetch_iterable_type_support_override_adjustment"),
  };
}
