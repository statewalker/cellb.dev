/**
 * What a CellB host supports, as one table: `createProjectRuntime` fills a project's
 * `unsupported` from it, and `hostDescription()` publishes it, so the two cannot disagree
 * (statewalker/cellb.dev#198). The fragment platform serves the description at
 * `/.well-known/host.json`; CellB only produces it.
 */
import { VERSION } from "../version.js";

/** Every wrangler binding kind CellB knows, supported or not. */
export const BINDING_KINDS = [
  "vars",
  "durable_objects",
  "kv_namespaces",
  "d1_databases",
  "r2_buckets",
  "queues",
  "workflows",
  "triggers",
  "assets",
  "services",
  "worker_loaders",
  "ai",
  "containers",
  "version_metadata",
  // Served on the host's CDP browser endpoint (Kitesurf), when it names one.
  "browser",
  // Cloudflare's, which CellB does not provide
  "hyperdrive",
  "vectorize",
  "analytics_engine_datasets",
  "send_email",
  "dispatch_namespaces",
  "mtls_certificates",
  "pipelines",
  "secrets_store_secrets",
  // Provided: info() everywhere; transforms with OffscreenCanvas in a browser, sharp in Node.
  "images",
] as const;
export type BindingKind = (typeof BINDING_KINDS)[number];

/** The kinds CellB does not provide on any host. */
const NEVER = new Set<BindingKind>([
  "hyperdrive",
  "vectorize",
  "analytics_engine_datasets",
  "send_email",
  "dispatch_namespaces",
  "mtls_certificates",
  "pipelines",
  "secrets_store_secrets",
]);

/**
 * The compatibility flags CellB acts on, both names of each (or that need nothing); others are
 * reported. Date and flags compile as workerd compiles them (compatibility-flags.ts), so each
 * flag is on from its compatibility date unless its disable flag says otherwise.
 */
export const KNOWN_COMPATIBILITY_FLAGS = [
  // storage.deleteAll() deletes the alarm too (on from 2026-02-24; deleteAllDeletesAlarm).
  "delete_all_preserves_alarm",
  "delete_all_deletes_alarm",
  // CellB's own: vec0 virtual tables in a Durable Object's SQLite.
  "sqlite_vec",
  // Node.js compatibility (on from 2026-08-04; hasNodeCompat): the bundlers map node:*.
  "nodejs_compat",
  "no_nodejs_compat",
  "nodejs_compat_v2",
  "no_nodejs_compat_v2",
  // node:async_hooks alone (hasNodeAls).
  "nodejs_als",
  "no_nodejs_als",
  // process.env holds the text vars (populatesProcessEnv).
  "nodejs_compat_populate_process_env",
  "nodejs_compat_do_not_populate_process_env",
  // Stubs of ctx.exports and persistent stubs (ctx.restore()) are stored with or without it.
  "allow_irrevocable_stub_storage",
  // What CellB does anyway: Worker code's fetch() reaches public addresses only (core/network.ts).
  "global_fetch_strictly_public",
  "assets_navigation_prefers_asset_serving",
  "assets_navigation_has_no_effect",
  // The project's WebSocket: send() while CONNECTING throws the standard's InvalidStateError,
  // and close() takes only 1000 and 3000-4999.
  "pedantic_wpt",
  "non_pedantic_wpt",
  // close() refuses a reason of more than 123 UTF-8 bytes (on from compatibility date 2026-03-03).
  "websocket_close_reason_byte_limit",
  "no_websocket_close_reason_byte_limit",
  // A WebSocketPair's ends and new WebSocket() clients start with binaryType "blob" (on from
  // 2026-03-17), else "arraybuffer".
  "websocket_standard_binary_type",
  "no_websocket_standard_binary_type",
  // A WebSocketPair end replies to a close frame by itself (on from 2026-04-07), else it is
  // half-open; accept({ allowHalfOpen }) decides either way.
  "web_socket_auto_reply_to_close",
  "web_socket_manual_reply_to_close",
  // connect()'s sockets give `protocol` (on from 2026-12-16; socketFlagsOf).
  "udp_ingress",
  "no_udp_ingress",
  // Worker code's global importScripts: none with it (on from 2024-03-04), else workerd's
  // unimplemented one (workerGlobalsFlagsOf).
  "no_global_importscripts",
  "global_importscripts",
  // workerd's navigator (on from 2022-03-21), with language and languages (from 2025-05-19).
  "global_navigator",
  "no_global_navigator",
  "enable_navigator_language",
  "disable_navigator_language",
  // An incoming request's signal aborts when its client goes away (on from 2026-11-17), and
  // subrequests made with the request take it (by flag; requestSignalFlagsOf).
  "enable_request_signal",
  "disable_request_signal",
  "request_signal_passthrough",
  "no_request_signal_passthrough",
  // A Durable Object's cross-request promises wait for its blockConcurrencyWhile() sections.
  "handle_cross_request_promise_resolution",
  "no_handle_cross_request_promise_resolution",
  // Queues and Workflows, read by their services (queue-workerd.ts, workflows.ts).
  "queues_json_messages",
  "no_queues_json_messages",
  "queue_expose_error_codes",
  "no_queue_expose_error_codes",
  "workflows_preserve_non_retryable_error_message",
  "workflows_replace_non_retryable_error_message",
  // A Fetcher's redirects: `redirect: "error"` taken (on from compatibility date 2026-12-22), and
  // `Authorization` dropped on a redirect to another origin (on from 2025-09-01).
  "fetch_redirect_error",
  "no_fetch_redirect_error",
  "strip_authorization_on_cross_origin_redirect",
  "retain_authorization_on_cross_origin_redirect",
  // Errors cross structuredClone(), storage, queues, attachments and RPC in workerd's own
  // encoding (on from 2026-04-21; enhancedErrorSerialization), else V8's.
  "enhanced_error_serialization",
  "legacy_error_serialization",
  // A Request's methods (all of kj's upper-cased, from 2024-10-14) and `cache` modes (the field
  // refused before 2024-11-11, then "no-store"; "no-cache" from 2025-08-07, "reload" by flag),
  // and the `cf.cacheControl` a mode sends (none from 2026-11-17).
  "upper_case_all_http_methods",
  "no_upper_case_all_http_methods",
  "cache_option_enabled",
  "cache_option_disabled",
  "cache_no_cache_enabled",
  "cache_no_cache_disabled",
  "cache_reload_enabled",
  "cache_reload_disabled",
  "cache_option_preserves_cache_control",
  "cache_option_overrides_cache_control",
  // Bodies read as iterables (from 2026-02-19), and objects with their own `toString` kept as text
  // (implied by it from 2026-01-15).
  "fetch_iterable_type_support",
  "no_fetch_iterable_type_support",
  "fetch_iterable_type_support_override_adjustment",
  "no_fetch_iterable_type_support_override_adjustment",
] as const;

export type BindingSupport =
  | { supported: true; note?: string }
  | { supported: false; requires: string };

/**
 * The host capabilities support depends on: the `ProjectHost` fields of the same names (only
 * whether each is given counts here).
 */
export interface HostCapabilities {
  ai?: unknown;
  browser?: unknown;
  containers?: unknown;
  services?: unknown;
  loadModules?: unknown;
}

/** Each binding kind's support on a host with `host`'s capabilities. */
export function bindingSupport(host: HostCapabilities): Record<BindingKind, BindingSupport> {
  const out = {} as Record<BindingKind, BindingSupport>;
  for (const kind of BINDING_KINDS)
    out[kind] = NEVER.has(kind)
      ? { supported: false, requires: "not provided by CellB" }
      : { supported: true };
  // The reasons are the words `unsupported` has always used.
  if (!host.ai) out.ai = { supported: false, requires: "give the host an OpenAI-compatible `ai`" };
  if (!host.browser)
    out.browser = { supported: false, requires: "give the host a CDP `browser` endpoint" };
  if (!host.containers)
    out.containers = { supported: false, requires: "the host has no container engine" };
  if (!host.services)
    out.services = {
      supported: false,
      requires: "only this script's own entrypoints",
    };
  if (!host.loadModules)
    out.worker_loaders = {
      supported: false,
      requires: "the host provides no module loader",
    };
  return out;
}

export const HOST_DESCRIPTION_SCHEMA = "https://cellb.dev/schemas/host-description/v1.json";

export interface HostDescription {
  $schema: typeof HOST_DESCRIPTION_SCHEMA;
  runtime: "cellb-node" | "cellb-browser";
  version: string;
  /** Every binding kind CellB knows, and whether this host supports it. */
  bindings: Record<BindingKind, BindingSupport>;
  supported: BindingKind[];
  unsupported: BindingKind[];
  compatibilityFlags: string[];
  /** Limits where known: in a browser, the origin's storage quota and use, in bytes. */
  limits: { storageQuota?: number; storageUsage?: number };
}

/**
 * What this host supports, as a JSON document. `host` holds the capabilities the host's projects
 * get (as passed to `loadProject`); a browser also reports its storage quota.
 */
export async function hostDescription(opts: {
  runtime: HostDescription["runtime"];
  host: HostCapabilities;
}): Promise<HostDescription> {
  const bindings = bindingSupport(opts.host);
  const kinds = [...BINDING_KINDS];
  const limits: HostDescription["limits"] = {};
  const storage = (globalThis as { navigator?: { storage?: StorageManager } }).navigator?.storage;
  if (opts.runtime === "cellb-browser" && storage?.estimate) {
    const { quota, usage } = await storage.estimate().catch(() => ({}) as StorageEstimate);
    if (quota !== undefined) limits.storageQuota = quota;
    if (usage !== undefined) limits.storageUsage = usage;
  }
  return {
    $schema: HOST_DESCRIPTION_SCHEMA,
    runtime: opts.runtime,
    version: VERSION,
    bindings,
    supported: kinds.filter((k) => bindings[k].supported),
    unsupported: kinds.filter((k) => !bindings[k].supported),
    compatibilityFlags: [...KNOWN_COMPATIBILITY_FLAGS],
    limits,
  };
}
