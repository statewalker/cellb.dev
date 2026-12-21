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

/** The compatibility flags `createProjectRuntime` acts on (or that need nothing); others are reported. */
export const KNOWN_COMPATIBILITY_FLAGS = [
  "delete_all_preserves_alarm",
  "delete_all_deletes_alarm",
  "sqlite_vec",
  "nodejs_compat",
  "nodejs_compat_v2",
  "websocket_standard_binary_type",
  "nodejs_compat_populate_process_env",
  "nodejs_compat_do_not_populate_process_env",
  // Stubs of ctx.exports and persistent stubs (ctx.restore()) are stored with or without it.
  "allow_irrevocable_stub_storage",
  // Accepted, not enforced: fetch reaches private addresses, as in local development (#388).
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
  // A WebSocketPair end replies to a close frame unless accept({ allowHalfOpen: true }).
  "web_socket_auto_reply_to_close",
  // A Fetcher's redirects: `redirect: "error"` taken (on from compatibility date 2026-12-22), and
  // `Authorization` dropped on a redirect to another origin (on from 2025-09-01).
  "fetch_redirect_error",
  "no_fetch_redirect_error",
  "strip_authorization_on_cross_origin_redirect",
  "retain_authorization_on_cross_origin_redirect",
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
