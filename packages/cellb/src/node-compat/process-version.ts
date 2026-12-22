/**
 * The Node.js version workerd's `process` reports (api/node/node-version.h, process.c++'s
 * `getVersions`): `version` and `versions`, every component but `node` empty ("we don't want to
 * provide real versions"). workerd 1.20261217.1 reports 22.23.4, or 24.22.2 with
 * `nodejs_process_version_24` (on from compatibility date 2026-11-24); its first `process`
 * (without `enable_nodejs_process_v2`) reports neither (statewalker/cellb.dev#583).
 */

/** What a project's `process` says of its version: none (`null`), as workerd's first process. */
export type ProcessVersion = { version: string; versions: Record<string, string> } | null;

/** The Node.js releases workerd 1.20261217.1 reports. */
export const WORKERD_NODE_VERSION_22 = "22.23.4";
export const WORKERD_NODE_VERSION_24 = "24.22.2";

/** The components of workerd's `process.versions`, in its order. */
const VERSION_KEYS = [
  "node",
  "v8",
  "modules",
  "zlib",
  "brotli",
  "zstd",
  "ares",
  "napi",
  "llhttp",
  "nghttp2",
  "acorn",
  "ada",
  "simdutf",
  "nbytes",
  "ncrypto",
  "uvwasi",
  "uv",
  "openssl",
  "sqlite",
  "icu",
  "undici",
  "simdjson",
  "unicode",
  "cldr",
  "tz",
  "cjs_module_lexer",
  "amaro",
  "merve",
] as const;

/**
 * workerd's version of `process` for a Worker whose flags give `processV2`
 * (`enable_nodejs_process_v2`) and `version24` (`nodejs_process_version_24`). Each call gives
 * new objects: the Worker may change its own.
 */
export function workerdProcessVersion(processV2: boolean, version24: boolean): ProcessVersion {
  if (!processV2) return null;
  const node = version24 ? WORKERD_NODE_VERSION_24 : WORKERD_NODE_VERSION_22;
  return {
    version: `v${node}`,
    versions: Object.fromEntries(VERSION_KEYS.map((k) => [k, k === "node" ? node : ""])),
  };
}

/**
 * Sets `target`'s `version` and `versions` to `version`'s, or removes both (`null`): a realm's
 * `process` (a site's modules use it) made the project's.
 */
export function setProcessVersion(target: Record<string, unknown>, version: ProcessVersion): void {
  if (version) {
    target.version = version.version;
    target.versions = version.versions;
  } else {
    delete target.version;
    delete target.versions;
  }
}
