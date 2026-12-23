/**
 * workerd's compatibility flags, and what CellB does with each.
 *
 * The flags come from workerd-compat-flags.capnp: the pinned workerd's
 * src/workerd/io/compatibility-date.capnp, copied verbatim under a two-line header that names the
 * release and the file's git blob id (`git show v<release>:src/workerd/io/compatibility-date.capnp`
 * in workerd's repository gives the body). `STATUS` is kept by hand, one entry per flag, keyed by
 * its enable flag. test/workerd-matrix.test.ts fails when a flag of the copy has no entry or an
 * entry names no flag, and when the copy is not the pinned workerd's (the `workerd`
 * devDependency); workerd-matrix.ts writes the inventory into docs/workerd-matrix.md.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const capnpFile = resolve(import.meta.dirname, "workerd-compat-flags.capnp");

export interface CompatFlag {
  /** The `CompatibilityFlags` field, as workerd's code reads it (`getFormDataParserSupportsFiles`). */
  field: string;
  ordinal: number;
  /** `$compatEnableFlag`. */
  enable: string;
  /** `$compatDisableFlag`. */
  disable?: string;
  /** `$compatEnableDate`: the first compatibility date with the flag on. */
  date?: string;
  /** `$compatEnableAllDates`: on whatever the date; only the disable flag turns it off. */
  allDates: boolean;
  /** `$experimental`: workerd takes the flag only when run with `--experimental`. */
  experimental: boolean;
  /** `$neededByFl`: read by Cloudflare's front line (FL); most such flags do nothing in workerd. */
  neededByFl: boolean;
  /** `$pythonSnapshotRelease`: changes Python Workers' snapshots. */
  pythonSnapshot: boolean;
  /** `$impliedByAfterDate`: on when one of `flags` (enable names) is on and the date is `date` or later. */
  impliedBy: { flags: string[]; date: string }[];
}

/** The copy's header and body; the body is the file workerd's repository holds, byte for byte. */
export function readCapnpCopy(text = readFileSync(capnpFile, "utf8")) {
  const header =
    /^# cellb: workerd (\S+) \(tag v\S+\), (\S+), git blob ([0-9a-f]{40}),\n# cellb: [^\n]*\n/.exec(
      text,
    );
  if (!header) throw new Error(`${capnpFile}: no "# cellb: workerd <release> ..." header`);
  const body = text.slice(header[0].length);
  const bytes = Buffer.from(body, "utf8");
  const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  return { release: header[1], path: header[2], blob: header[3], actualBlob: blob, body };
}

/** Comments out (from `#` to the end of the line, outside string literals). */
function withoutComments(text: string): string {
  return text.replace(/"(?:[^"\\\n]|\\.)*"|#[^\n]*/g, (m) => (m.startsWith("#") ? "" : m));
}

/**
 * The flags of `struct CompatibilityFlags`, in workerd's code order (the order of declaration,
 * which compile.rs applies implications in); fields without a flag name are skipped.
 */
export function parseCompatFlags(capnp = readCapnpCopy().body): CompatFlag[] {
  const text = withoutComments(capnp);
  const start = text.indexOf("struct CompatibilityFlags");
  if (start < 0) throw new Error("no struct CompatibilityFlags");
  let depth = 0;
  let end = text.indexOf("{", start);
  for (let i = end; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) {
      end = i;
      break;
    }
  }
  const struct = text.slice(text.indexOf("{", start) + 1, end);
  const annotation = /\$(\w+)(?:\s*\(((?:[^()"]|"[^"]*")*)\))?/g;
  const strings = (args: string) => [...args.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  const flags: (CompatFlag & { impliedByFields: { fields: string[]; date: string }[] })[] = [];
  for (const m of struct.matchAll(/(\w+)\s*@(\d+)\s*:\s*Bool\b([^;]*);/g)) {
    const flag = {
      field: m[1],
      ordinal: Number(m[2]),
      enable: "",
      allDates: false,
      experimental: false,
      neededByFl: false,
      pythonSnapshot: false,
      impliedBy: [],
      impliedByFields: [] as { fields: string[]; date: string }[],
    } as CompatFlag & { impliedByFields: { fields: string[]; date: string }[]; date?: string };
    for (const [, name, args = ""] of m[3].matchAll(annotation)) {
      if (name === "compatEnableFlag") flag.enable = strings(args)[0];
      else if (name === "compatDisableFlag") flag.disable = strings(args)[0];
      else if (name === "compatEnableDate") flag.date = strings(args)[0];
      else if (name === "compatEnableAllDates") flag.allDates = true;
      else if (name === "experimental") flag.experimental = true;
      else if (name === "neededByFl") flag.neededByFl = true;
      else if (name === "pythonSnapshotRelease") flag.pythonSnapshot = true;
      else if (name === "impliedByAfterDate") {
        const date = /date\s*=\s*"([^"]*)"/.exec(args)?.[1];
        const fields = strings(args.replace(/date\s*=\s*"[^"]*"/, ""));
        if (!date || !fields.length)
          throw new Error(`${flag.field}: bad $impliedByAfterDate(${args})`);
        flag.impliedByFields.push({ fields, date });
      } else throw new Error(`${flag.field}: unknown annotation $${name}`);
    }
    if (flag.allDates && flag.date)
      throw new Error(`${flag.field}: both an enable date and all dates`);
    if (!flag.enable) {
      if (flag.disable || flag.date) throw new Error(`${flag.field}: no enable flag`);
      continue; // obsolete fields keep their ordinal and nothing else
    }
    flags.push(flag);
  }
  const byField = new Map(flags.map((f) => [f.field, f]));
  for (const flag of flags) {
    flag.impliedBy = flag.impliedByFields.map(({ fields, date }) => ({
      date,
      flags: fields.map((field) => {
        const by = byField.get(field);
        if (!by) throw new Error(`${flag.field}: implied by unknown field ${field}`);
        return by.enable;
      }),
    }));
  }
  return flags.map(({ impliedByFields: _, ...flag }) => flag);
}

/** The module src/project/compatibility-flags.ts reads the flags from. */
export const flagTableFile = resolve(
  import.meta.dirname,
  "../src/project/compatibility-flag-table.ts",
);

/** compatibility-flag-table.ts as `flags` give it. */
export function renderFlagTableModule(
  flags = parseCompatFlags(),
  release = readCapnpCopy().release,
): string {
  const lines = flags.map((f) =>
    [
      f.enable,
      f.disable ?? "-",
      f.allDates ? "*" : (f.date ?? "-"),
      ...f.impliedBy.map((rule) => `${rule.flags.join(",")}@${rule.date}`),
    ].join(" "),
  );
  return [
    `// Generated from conformance/workerd-compat-flags.capnp (workerd ${release}) by`,
    "// `npx tsx conformance/workerd-matrix.ts`: do not edit. test/workerd-matrix.test.ts checks it.",
    "",
    "/**",
    " * workerd's compatibility flags, one a line in workerd's code order: the enable name, the",
    " * disable name (`-`: none), the enable date (`*`: every date; `-`: none), then each",
    " * `$impliedByAfterDate` as `<enable name>[,<enable name>]@<date>`.",
    " */",
    `export const COMPATIBILITY_FLAG_TABLE = \`\n${lines.join("\n")}\n\`;`,
    "",
    "/**",
    " * The schema field number (`@<n>`) of each line of the table, in the table's order: workerd's",
    " * `Cloudflare.compatibilityFlags` lists the flags by it, which is not quite the code order.",
    " */",
    "export const COMPATIBILITY_FLAG_ORDINALS =",
    `  "${flags.map((f) => f.ordinal).join(" ")}";`,
    "",
    "/**",
    " * The flags CellB behaves as with on, observably, whatever a project's date and flags (the",
    ' * `differs` entries `as: "enabled"` of conformance/compat-flags.ts): `createProjectRuntime`',
    " * reports each one a project's date leaves off.",
    " */",
    "export const ALWAYS_ON_FLAGS =",
    `  "${flags
      .filter((f) => STATUS[f.enable]?.status === "differs" && STATUS[f.enable]?.as === "enabled")
      .map((f) => f.enable)
      .join(" ")}";`,
    "",
    "/** Those of them that are Node.js modules: CellB gives them under nodejs_compat only. */",
    "export const NODE_MODULE_FLAGS =",
    `  "${flags
      .filter((f) => STATUS[f.enable] === NODE_MODULE)
      .map((f) => f.enable)
      .join(" ")}";`,
    "",
  ].join("\n");
}

/** What CellB does with a flag. */
export type CompatStatus = "honoured" | "as-enabled" | "as-disabled" | "not-applicable" | "differs";

export interface FlagStatus {
  status: CompatStatus;
  /**
   * Markdown. `honoured`: how; `as-enabled`/`as-disabled`: why no Worker can tell;
   * `not-applicable`: the feature CellB lacks; `differs`: the difference, precisely.
   */
  note: string;
  /** `honoured`: the code, as `<file under the package>#<identifier>` (the test checks they exist). */
  code?: string[];
  /** `differs`: the mode CellB always behaves as, when it is one (the page derives who sees it). */
  as?: "enabled" | "disabled";
  /** `differs` without `as`: whether a new project (no flags, the pinned release's date) sees it. */
  newProjects?: boolean;
  /** A statewalker/cellb.dev issue about it. */
  issue?: number;
}

const honoured = (code: string[], note: string): FlagStatus => ({ status: "honoured", code, note });
const asEnabled = (note: string): FlagStatus => ({ status: "as-enabled", note });
const notApplicable = (note: string): FlagStatus => ({ status: "not-applicable", note });
/** CellB always behaves as with the flag on (`as: "enabled"`) or off, observably. */
const differsAs = (as: "enabled" | "disabled", note: string): FlagStatus => ({
  status: "differs",
  as,
  note,
});
/** CellB behaves as neither mode, or as each on one host. */
const differs = (newProjects: boolean, note: string): FlagStatus => ({
  status: "differs",
  newProjects,
  note,
});

const UNREAD = notApplicable(
  "workerd 1.20261217.1 does not read it (no code outside the flag table does): only Cloudflare's own services may",
);
const OBSOLETE = notApplicable("Obsolete: it changes nothing in workerd either.");
const PYTHON = notApplicable(
  "Python Workers: CellB does not run them (`checkRunnableConfig` refuses a `.py` main module).",
);
const FL = notApplicable(
  "Read by Cloudflare's front line (`$neededByFl`), not by workerd: no effect outside Cloudflare.",
);
/** A Node.js module workerd gates behind its own flag (implied by `nodejs_compat` from a date). */
const NODE_MODULE = differsAs(
  "enabled",
  "Under nodejs_compat CellB gives the module whatever this flag: on Node, Node's own (a working one where workerd's is a stub); in Chromium, what CellB's browser bundler resolves for it (node-compat/modules.ts, else webrun-modules' polyfills).",
);
/** Behaviour Node and Chromium both give the standard way, which workerd gives only with the flag. */
const standard = (cellb: string, workerdOff: string) =>
  differsAs(
    "enabled",
    `CellB: ${cellb} (the host's, Node's and Chromium's). workerd without the flag: ${workerdOff}.`,
  );
/** `cache_option_enabled`, `cache_no_cache_enabled`, `cache_reload_enabled` (statewalker/cellb.dev#274). */
const CACHE_MODES = honoured(
  ["src/project/compat-flags.ts#requestPolicyOf", "src/ws/workers-fetch.ts#cacheValue"],
  "By date and flags (a project's, or a Worker Loader's code's own), as workerd's `Request` reads `cache`: before 2024-11-11 (or with `cache_option_disabled`) it refuses the field (`Error: The 'cache' field on 'RequestInitializerDict' is not implemented.`; a Request given as the init passes) and declares no `cache`; after, it takes `no-store`, `no-cache` with `cache_no_cache_enabled` (implied by `cache_option_enabled` from 2025-08-07) and `reload` with `cache_reload_enabled`, and refuses any other (`TypeError: Unsupported cache mode: <mode>`), its `cf` checked against the mode as workerd checks it. `new Request()`, the global `fetch()` and a Fetcher's `fetch(url, init)` (a service binding, a Durable Object's stub, `ctx.exports`, `env.ASSETS`) read it alike. A request with a mode is sent as workerd sends it: `Cache-Control` and `Pragma` `no-cache`, each unless it has its own (to the internet as the host's own `no-store`, which adds them in Node and Chromium alike, a browser without a CORS preflight), and the `cf` a Fetcher's far side reads with workerd's `cacheTtl`, `cacheLevel` and `cacheForceRevalidate`. One difference left (docs/gaps.md): a request Worker code receives (its fetch handler's) has a `cache` getter, `undefined`, in a project before 2024-11-11 too.",
);
const EVAL = differsAs(
  "enabled",
  "CellB never forbids code generation from strings: `eval()` and `new Function()` work at startup and while handling an event. workerd forbids them while handling an event (`EvalError: Code generation from strings disallowed for this context`) unless `allow_insecure_inefficient_logged_eval`, and at startup unless `allow_eval_during_startup` (on from 2025-06-01).",
);
const NODE_EOL = differs(
  false,
  "CellB removes nothing: Node.js modules are the host Node.js's own on Node and CellB's polyfills in Chromium, whatever these flags (none of them is on by date before 2027-04-30).",
);

/**
 * CellB's status for every flag of the pinned workerd, keyed by its enable flag. Decided from
 * workerd's source (what reads the flag) and CellB's code, and probed with `workerd serve` where
 * that was unclear.
 */
export const STATUS: Record<string, FlagStatus> = {
  formdata_parser_supports_files: standard(
    "`request.formData()` gives a file field as a `File`",
    "it gives the file's text",
  ),
  fetch_refuses_unknown_protocols: standard(
    "`fetch()` of a URL that is not http(s) rejects with the host's TypeError (`fetch failed` on Node), not workerd's `TypeError: Fetch API cannot load: <url>`",
    "it sends the request as http",
  ),
  html_rewriter_treats_esi_include_as_void_tag: differsAs(
    "disabled",
    "CellB's HTMLRewriter (lol-html as html-rewriter-wasm, bindings/html-rewriter.ts) is built with `enableEsiTags: false`: `<esi:include>` needs an end tag, as without the flag.",
  ),
  durable_object_fetch_requires_full_url: standard(
    "a Durable Object stub's `fetch()` takes an absolute URL only (the host's `Request` refuses a relative one)",
    "a relative URL is read against `https://fake-host/`",
  ),
  streams_byob_reader_detaches_buffer: standard(
    "a BYOB read detaches the buffer of the view it is given",
    "the buffer stays attached",
  ),
  streams_enable_constructors: standard(
    "`new ReadableStream()`/`new WritableStream()` take JavaScript sources and sinks",
    "the constructors refuse them",
  ),
  workers_api_getters_setters_on_prototype: standard(
    "API properties are accessors on prototypes (for CellB's own `Request`, `Response` and `Headers` on the host class's prototype, one level up: `Request.prototype` has no own `url`)",
    "they are own properties of each instance",
  ),
  minimal_subrequests: FL,
  no_cots_on_external_fetch: FL,
  url_standard: standard("`URL` is the WHATWG one", "the original, kj::Url-based `URL`"),
  global_navigator: honoured(
    [
      "src/project/wrangler.ts#navigatorFlagsOf",
      "src/project/workers-navigator.ts#workersNavigator",
      "src/project/workers-global-names.ts#writableGlobalDefines",
    ],
    "By date and flag: Worker code's `navigator` and `Navigator` are workerd's (`userAgent` `Cloudflare-Workers`, `hardwareConcurrency` 1, `platform` \"\", `sendBeacon()` through the Worker's `fetch`, `new Navigator()` refused), or neither. They are substituted into the bundle as the other Workers globals, `globalThis.navigator` included, and stay assignable as workerd's global properties; `\"navigator\" in globalThis` still reads the host's, and so does `globalThis.navigator` on an in-browser site (`createProjectSite`), whose modules get the bare names alone. Code a Worker Loader loads gets workerd's navigator whatever its own date (its flags: statewalker/cellb.dev#350).",
  ),
  capture_async_api_throws: standard(
    "the asynchronous APIs reject rather than throw",
    "some throw synchronously",
  ),
  r2_public_beta_bindings: UNREAD,
  durable_object_alarms: OBSOLETE,
  dont_substitute_null_on_type_error: standard(
    "an argument of the wrong type is a TypeError",
    "some APIs take it as null",
  ),
  transformstream_enable_standard_constructor: standard(
    "`new TransformStream(transformer)` is the standard one",
    "it ignores the transformer and gives an identity stream of bytes",
  ),
  r2_list_honor_include: differsAs(
    "enabled",
    "`bucket.list()` returns an object's metadata only for its `include` fields (bindings/r2.ts); workerd without the flag returns both always.",
  ),
  export_commonjs_default: differsAs(
    "enabled",
    "A CommonJS module's default export is its `module.exports` (bindings/cjs-module.ts); workerd without the flag gives `{ default: module.exports }`.",
  ),
  durable_object_rename: OBSOLETE,
  web_socket_compression: differs(
    false,
    "CellB does not negotiate by this flag: a client `WebSocket` offers what the host's offers (Chromium's permessage-deflate), and a WebSocketPair end never compresses.",
  ),
  nodejs_compat: honoured(
    ["src/project/wrangler.ts#hasNodeCompat"],
    "By date (on from 2026-08-04) and flags (`no_nodejs_compat`, and `nodejs_compat_v2`'s): `node:*` modules, `require()` of them, `process.env`, and the browser's polyfills. On Node, Worker code runs in the host's realm, so it sees Node's `process` and `Buffer` globals even without it (see `nodejs_compat_v2`).",
  ),
  tcp_sockets_support: OBSOLETE,
  response_redirect_url_standard: standard(
    "`Response.redirect()` serializes its URL with the WHATWG parser (`/a%20b`)",
    "the URL is kept as given",
  ),
  experimental: differs(
    false,
    "CellB reads it for `ctx.storage.sql.ingest()` only (`sqlExperimental`, core/object-host.ts); each experimental API it unlocks in workerd CellB gives or lacks whatever the flag (see the experimental flags).",
  ),
  durable_object_get_existing: notApplicable(
    "Not available in workerd either (work in progress); CellB has no such stub.",
  ),
  http_headers_getsetcookie: standard(
    "`Headers.getSetCookie()` exists and iteration gives each `set-cookie` apart",
    "no `getSetCookie()`, and the values joined",
  ),
  dynamic_dispatch_tunnel_exceptions: notApplicable(
    "Dynamic dispatch (dispatch namespaces) is not in CellB; workerd 1.20261217.1 does not read it either.",
  ),
  service_binding_extra_handlers: notApplicable(
    "CellB's service bindings have no `queue()` or `scheduled()` method.",
  ),
  no_cf_botmanagement_default: differsAs(
    "enabled",
    "An incoming `request.cf` carries no `botManagement` (workerd serve's peer blob); workerd without the flag adds default bot-management data.",
  ),
  urlsearchparams_delete_has_value_arg: standard(
    "`URLSearchParams` `delete()` and `has()` take the value argument",
    "they ignore it",
  ),
  strict_compression_checks: standard(
    "a `DecompressionStream` errors on trailing data or a truncated input, with the host's message (an empty one on Node) where workerd says `Trailing bytes after end of compressed data`",
    "trailing data is accepted",
  ),
  brotli_content_encoding: standard(
    "`fetch()` decodes a `br` response",
    "a `br` body is left encoded",
  ),
  strict_crypto_checks: standard(
    "Web Crypto checks keys and parameters as the host's implementation does",
    "workerd skips its additional checks",
  ),
  rtti_api: notApplicable("`workerd:rtti` is not in CellB."),
  webgpu: OBSOLETE,
  crypto_preserve_public_exponent: standard(
    "an RSA key's `publicExponent` is a Uint8Array",
    "an ArrayBuffer",
  ),
  vectorize_query_metadata_optional: notApplicable(
    "Vectorize: CellB provides no `vectorize` binding.",
  ),
  unsafe_module: notApplicable("`workerd:unsafe` is not in CellB."),
  js_rpc: differs(
    false,
    "CellB does not read it: whether a Durable Object class that does not extend `DurableObject` takes RPC calls is CellB's own rule (core/object-host.ts), not this flag's.",
  ),
  no_global_importscripts: honoured(
    [
      "src/project/worker-globals-flags.ts#workerGlobalsFlagsOf",
      "src/project/workers-import-scripts.ts#unimplementedImportScripts",
      "src/project/workers-global-names.ts#WRITABLE_GLOBAL_NAMES",
    ],
    "By date and flag: with it Worker code has no `importScripts` (not a browser worker's own), without it (before 2024-03-04, or `global_importscripts`) workerd's, which throws `Failed to execute 'importScripts' on 'WorkerGlobalScope': the method is not implemented.`. As every substituted global, by its bare name and as `globalThis.importScripts`/`self.importScripts`; a site's modules get the bare name only, and `\"importScripts\" in globalThis` is the realm's.",
  ),
  nodejs_als: honoured(
    ["src/project/wrangler.ts#hasNodeAls"],
    "By flag (`no_nodejs_als` turns it off): `node:async_hooks` resolves without nodejs_compat (Node's own on Node; CellB's polyfill and continuation tracking in Chromium, which bring the other nodejs_compat polyfills with them).",
  ),
  queues_json_messages: honoured(
    ["src/bindings/queue-workerd.ts#queueCompat"],
    "By date and flags: messages sent as JSON, or as V8 serialization.",
  ),
  python_workers: PYTHON,
  fetcher_no_get_put_delete: differsAs(
    "enabled",
    "Service bindings and Durable Object stubs have no `get()`/`put()`/`delete()` shortcuts (a property of that name is an RPC method); workerd without the flag makes them `fetch()` shortcuts.",
  ),
  unwrap_custom_thenables: differsAs(
    "enabled",
    "A thenable is awaited as the language awaits it wherever CellB awaits a Worker's value; workerd without the flag does not unwrap custom thenables its APIs receive.",
  ),
  rpc: differsAs(
    "enabled",
    "Service bindings and Durable Object stubs always take RPC calls; workerd without the flag gives them `fetch()` alone.",
  ),
  internal_stream_byob_return_view: standard(
    "a BYOB read at the end gives `done` with an empty view (`Uint8Array(0)`)",
    "`value` is `undefined`",
  ),
  blob_standard_mime_type: differsAs(
    "enabled",
    "CellB: a body's Blob (`blob()` of a Request or a Response) has workerd's type with the flag, its `Content-Type` parsed and serialized as workerd's MimeType does (`text/plain;charset=UTF-8`; `src/ws/blob-type.ts`), whatever the project's date and flags. workerd without the flag: the `Content-Type` as it is (`TEXT/Plain; Charset=UTF-8`), for every body the Worker reads. The Blob constructor lower-cases its `type` in both (docs/gaps.md).",
  ),
  fetch_standard_url: standard(
    "`fetch()` parses its URL with the WHATWG parser",
    "its original parser",
  ),
  nodejs_compat_v2: differs(
    false,
    "Read with `nodejs_compat` (`hasNodeCompat`, by date and flag), but CellB gives its additions under plain `nodejs_compat` too: built-ins by their bare names, and the `Buffer` and `process` globals; and on Node Worker code sees Node's own `Buffer` and `process` even without either flag. A Worker Loader's code follows it by its own date and flags (`nodeCompatGlobals`): without it, `process`, `Buffer`, `global`, `setImmediate` and `clearImmediate` are no globals of the loaded code, as on workerd, a site's loader's included (except in Chromium without `isolateScript` or a site, where it runs in the page's realm from Blob URLs and sees the page's globals); with it, a browser gives it `process`, `Buffer` and `global`, but no `setImmediate` or `clearImmediate`. `import.meta.resolve()` and the `require()` of `createRequire()` name a bare built-in `node:<name>` under this flag only, as workerd's (but the `require()` of a Worker Loader's code, Node's or the polyfills', takes bare names whatever the flag).",
  ),
  global_fetch_strictly_public: notApplicable(
    "No effect in workerd (its configuration's `globalOutbound` decides); CellB's `fetch()` reaches public addresses only by default (core/network.ts), as workerd's.",
  ),
  new_module_registry: differs(
    true,
    "`import.meta` is workerd serve's by date and flag, on Node, in browser bundles and on sites (src/project/import-meta.ts, `workerdImportMeta`: the host reshapes the module's own): with the flag `main` true, `url` `file:///bundle/index.js` (workerd serve bundles a project into one module, `index.js`), `filename`, `dirname` and `resolve()` (workerd's errors; Node.js built-ins as `node:` under nodejs_compat_v2), without it an empty object with no prototype. `node:module`'s `createRequire()` takes what workerd's takes, with its errors (so `createRequire(import.meta.url)` throws without the flag; src/node-compat/module.ts, `createRequirePath`). A dynamic `import()` left to run time (a computed specifier) resolves as workerd's (src/project/dynamic-import.ts): with the flag by URL against `file:///bundle/index.js`, a query or fragment ignored, `Error: Module not found: <URL>` for nothing; without it by path, `Error: No such module \"<path>\".`; a loaded Worker's against its own modules. The `require()` `createRequire()` makes is workerd's (src/project/workerd-require.ts): with the flag by URL against the path given (the bundle's namespace, a built-in's default, `Module not found: <specifier>`, `Circular dependency when resolving module` while the bundle is evaluated), without it by kj path from the path's directory (`No such module \"<path>\".`, a path with a query or a fragment refused); a Worker Loader's code keeps the host's.",
  ),
  cache_option_enabled: CACHE_MODES,
  kv_direct_binding: UNREAD,
  allow_custom_ports: FL,
  increase_websocket_message_size: differs(
    true,
    "`cellb serve`'s sockets read it, the host's `WebSocket` does not. workerd limits what a socket receives from the network (an HTTP client's socket through a 101 response, a `new WebSocket()` client's) to 32 MiB (`WEBSOCKET_MAX_MESSAGE_SIZE`; kj's own 1 MiB is overridden), 128 MiB with this experimental flag (`workerd serve --experimental`): the client of a bigger message gets close 1009 `Message is too large: <n> > <room left>`, and the Worker's end an `error` event (`WebSocket protocol error; protocolError.statusCode = 1009; protocolError.description = Message is too large: …`) and no `close` event. `cellb serve` refuses so for the sockets its 101 answers give, by date and flag (src/peer/celld-peer.ts, `bridgeUpgrade`; src/project/wrangler.ts, `webSocketFlagsOf`); a `new WebSocket()` client's socket takes any size, with the flag or without, and a socket to a Durable Object another node owns takes 32 MiB whatever the owner's flag. The ends of a WebSocketPair, and the sockets between a Worker and its Durable Objects, have no limit in workerd either (`workerd serve` delivers 129 MiB), as in CellB.",
  ),
  internal_writable_stream_abort_clears_queue: standard(
    "`abort()` clears a writable stream's queue at once",
    "workerd's internal streams clear it lazily, and can hang",
  ),
  python_workers_development: PYTHON,
  nodejs_zlib: NODE_MODULE,
  replica_routing: notApplicable("Durable Object replicas are not in CellB."),
  enable_d1_with_sessions_api: notApplicable(
    "Obsolete: workerd gives D1's `withSession()` to every Worker. (CellB's D1 binding has no `withSession()`, whatever the flag.)",
  ),
  handle_cross_request_promise_resolution: honoured(
    ["src/project/wrangler.ts#handlesCrossRequestPromises"],
    "By date and flags: a Durable Object's promise settled from another request runs its continuations once the object's open `blockConcurrencyWhile()` sections end.",
  ),
  set_tostring_tag: differsAs(
    "enabled",
    "CellB: API objects have their `Symbol.toStringTag` (`[object Headers]`; the host's, Node's and Chromium's), and so do the bindings (`[object KvNamespace]`, `[object DurableObject]`; src/core/resource-type.ts), but for `Cloudflare`, which follows the flag (src/core/workerd-extensions.ts, `cloudflareGlobal`). workerd without the flag: `[object Object]`.",
  ),
  upper_case_all_http_methods: honoured(
    ["src/project/compat-flags.ts#requestPolicyOf", "src/ws/workers-fetch.ts#methodValue"],
    "By date and flags, as workerd's `Request` reads a method: from 2024-10-14 (or with the flag) every method kj knows is taken in any case and upper-cased (`patch` is `PATCH`); before, only `get`, `post`, `put`, `delete`, `head` and `options` are, and a lower-case `patch` is refused. Either way a method kj does not know, `CONNECT` in any case, is refused (`TypeError: Invalid HTTP method string: <method>`). Whatever the flag, `TRACE`, which kj knows, is refused by the host's `Request` CellB's is built on (Node: `'TRACE' HTTP method is unsupported.`; scenario `request-flags-trace`, docs/gaps.md).",
  ),
  python_external_packages: OBSOLETE,
  disable_top_level_await_in_require: differsAs(
    "enabled",
    "CellB's bundler (esbuild) refuses top-level await in a module that is `require()`d; workerd without the flag runs it.",
  ),
  "fixup-transform-stream-backpressure": standard(
    "`TransformStream` applies backpressure as the standard says",
    "the original backpressure bug",
  ),
  tail_worker_user_spans: OBSOLETE,
  cache_no_cache_enabled: CACHE_MODES,
  python_workers_20250116: PYTHON,
  request_cf_overrides_cache_rules: FL,
  memory_cache_delete: notApplicable(
    "workerd's memory cache binding is not in CellB (Wrangler cannot configure one).",
  ),
  unique_ctx_per_invocation: asEnabled(
    "Each event gets a `ctx` of its own (core/runtime.ts), as workerd gives every Worker whatever its date: the flag is obsolete.",
  ),
  queue_consumer_no_wait_for_wait_until: differs(
    false,
    "CellB does not read it: a queue consumer's batch is acknowledged as CellB's queue service does (bindings/queue-workerd.ts), not by this flag.",
  ),
  nodejs_compat_populate_process_env: honoured(
    ["src/project/wrangler.ts#populatesProcessEnv"],
    "By date (from 2025-04-01 under nodejs_compat) and flags: `process.env` holds the project's text `vars`.",
  ),
  cache_api_request_cf_overrides_cache_rules: FL,
  disallow_importable_env: differsAs(
    "disabled",
    "`env` and `exports` of `cloudflare:workers` are always given; workerd with the flag gives neither.",
  ),
  assets_navigation_prefers_asset_serving: honoured(
    ["src/project/wrangler.ts#navigationPrefersAssetServing"],
    "By date and flags: with a Worker and no static routing, `not_found_handling` answers a navigation request.",
  ),
  cache_api_compat_flags: notApplicable(
    "It only changes what workerd tells Cloudflare's cache service (api/cache.c++); CellB's Cache API runs in process.",
  ),
  python_workers_durable_objects: OBSOLETE,
  streaming_tail_worker: OBSOLETE,
  urlpattern_standard: differs(
    true,
    "`URLPattern` is the host's, the standard one (as with the flag), where the host has one: Chromium's, and Node.js 24's (a global from 24.0); on Node.js 22, which has none, Worker code gets urlpattern-polyfill's, standard too (workers-globals-module.ts), whose errors say more than workerd's `Failed to construct URLPattern`. workerd without the flag compiles patterns with its legacy parser (`jsg::UrlPattern`).",
  ),
  enable_weak_ref: standard(
    "`WeakRef` and `FinalizationRegistry` are always there",
    "they are removed",
  ),
  request_signal_passthrough: honoured(
    [
      "src/project/wrangler.ts#requestSignalFlagsOf",
      "src/ws/request-signal.ts#signalFor",
      "src/ws/workers-fetch.ts#subrequestOf",
    ],
    "By flag (`no_request_signal_passthrough` turns it off): a subrequest made with an incoming request takes its `signal` (`fetch(new Request(url, request))`, `fetch(url, { signal: request.signal })`, the signal of a copy or a clone), so it is aborted when the client goes away; without it, none does (nor a stub's `fetch()`), and only a signal of the Worker's own (`AbortSignal.any([request.signal])`) reaches a subrequest.",
  ),
  enable_navigator_language: honoured(
    [
      "src/project/wrangler.ts#navigatorFlagsOf",
      "src/project/workers-navigator.ts#workersNavigator",
    ],
    'By date and flags: `navigator.language` is `en` and `navigator.languages` `["en"]`, or neither.',
  ),
  enable_web_file_system: notApplicable(
    "The Web File System API (`navigator.storage`) is not in CellB.",
  ),
  enable_abortsignal_rpc: differsAs(
    "disabled",
    "CellB's RPC cannot send an `AbortSignal` (structured cloning refuses it), as without the flag.",
  ),
  allow_eval_during_startup: EVAL,
  enable_request_signal: honoured(
    [
      "src/project/wrangler.ts#requestSignalFlagsOf",
      "src/core/closing-signal.ts#closingWith",
      "src/peer/workerd-http.ts#withClientSignal",
      "src/ws/request-signal.ts#disconnectsWith",
    ],
    "By date (on from 2026-11-17) and flags (`disable_request_signal`): an incoming request's `signal` aborts with `AbortError: The client has disconnected` when the client goes away before the handler is done: on `cellb serve`, when the connection is reset (a FIN is a half-close, as workerd's server reads it); in the browser host, when the page gives up on an answer the Worker streams (Chromium tells a ServiceWorker nothing of a request the page gives up on before its answer starts, so a handler still working on one is not told: docs/gaps.md). As on workerd, the handler is done once it threw, or answered with no body, bytes or another server's body, and not while the Worker streams its body itself. Without the flag it does not abort so. Either way it also aborts when CellB's runtime closes, which workerd has no counterpart of.",
  ),
  connect_pass_through: notApplicable("Outbound Workers (`globalOutbound`) are not in CellB."),
  nonclass_entrypoint_reuses_ctx_across_invocations: differsAs(
    "disabled",
    "Each event gets a new `ctx`; workerd with the flag reuses one across a non-class entrypoint's events.",
  ),
  bind_asynclocalstorage_snapshot_to_request: honoured(
    [
      "src/project/compat-flags.ts#bindsAsyncLocalStorageSnapshot",
      "src/bindings/loaded-worker-events.ts#loadedWorkerEvents",
      "src/core/io-context.ts#checkIoContext",
      "src/node-compat/request-bound-async-hooks.ts#requestBoundAsyncHooks",
      "src/node-compat/async_hooks.ts#AsyncResource",
    ],
    "By date and flag, on Node (Node's `node:async_hooks`, its `AsyncLocalStorage` and `AsyncResource` subclassed) and in browsers (CellB's polyfill, which has `AsyncResource` now): a function `AsyncLocalStorage.snapshot()` or `AsyncLocalStorage.bind()` returns in a request throws workerd's `Error: Cannot call this AsyncLocalStorage bound function outside of the request in which it was created.` when it runs in another one, checked before the snapshot's argument; so do an `AsyncResource`'s `bind()`, `runInAsyncScope()` and static `bind()` when it was made in a request inside an `AsyncLocalStorage` run (of any store, `undefined` and `exit()` too), or in a Durable Object's event (workerd's async frame). A stateless event (a fetch, a cron's, a queue batch) is a request of its own, and so is each call into a Worker's entrypoints (`ctx.exports`, a service binding to itself or to another project), binding by the callee's flag; all the events of one Durable Object instance, from its constructor on, share its I/O context, as a workerd actor's (a new instance after hibernation or a restart has a new one). What a module's top level binds, and an `AsyncResource` made in a stateless request outside every run (workerd's root frame), run anywhere, as everything does without the flag. A WebSocket end's listeners run in the request that accepted it, an RpcTarget's methods in the object or the stateless request it was sent from, and each call into code a Worker Loader loads is a request of its own, binding by that code's own flag. Where CellB cannot tell the request, the function runs: code a Worker Loader loads into a browser realm without an isolate binds to the request of the Worker that calls it, and in a browser, code a Worker Loader is sent as modules binds only before its first `await` (docs/gaps.md).",
  ),
  throw_on_unrecognized_import_assertion: differsAs(
    "enabled",
    "Import attributes are esbuild's to check when CellB bundles: it refuses a `type` it does not know; workerd without the flag ignores unknown attributes.",
  ),
  python_workflows: PYTHON,
  unsupported_process_actual_platform: differs(
    false,
    "On Node `process.platform` is the host's own (`linux` only on Linux); CellB's browser `process` says `browser`. workerd says `linux` unless the flag.",
  ),
  enable_nodejs_process_v2: differs(
    true,
    "On Node `process` is Node's own, whole, whatever the flag (but for the Node.js version it reports, workerd's for the flags: `nodejs_process_version_24`); in Chromium it is CellB's partial one (node-compat/process.ts: `env`, `nextTick`, `platform`, `version`, …). Without the flag workerd's first process reports no `version` or `versions`, and neither does CellB's.",
  ),
  set_event_target_this: standard(
    "a listener object's `handleEvent` runs with `this` the listener, and a listener function with `this` the target",
    "`this` is not set as the standard says",
  ),
  set_forwardable_email_full_headers: notApplicable("Email events are not in CellB."),
  enable_nodejs_http_modules: NODE_MODULE,
  pedantic_wpt: differs(
    false,
    "Read by flag (`webSocketFlagsOf`) for WebSocket (`send()` while CONNECTING throws InvalidStateError; `close()` codes) and for `Response` status texts; its other changes in workerd (events, Web Crypto, and the flags it implies from their dates: `strip_bom_in_read_all_text`, `text_decoder_replace_surrogates`) CellB gives always, as Node and Chromium do.",
  ),
  expose_global_message_channel: honoured(
    [
      "src/project/worker-globals-flags.ts#workerGlobalsFlagsOf",
      "src/project/worker-globals-flags.ts#hiddenGlobalsOf",
      "src/project/workers-global-names.ts#WRITABLE_GLOBAL_NAMES",
    ],
    "By date and flag: with it Worker code has `MessageChannel` (CellB's, whose listeners' exceptions are the Worker's and whose idle ports do not keep a Node host alive) and `MessagePort`, without it (before 2025-08-15, or `no_expose_global_message_channel`) neither. As every substituted global, by its bare name and as `globalThis.MessageChannel`/`self.MessageChannel`; a site's modules get the bare names only, and `\"MessageChannel\" in globalThis` is the realm's. Code a Worker Loader loads does not follow its own date and flags for them (statewalker/cellb.dev#350).",
  ),
  enable_nodejs_http_server_modules: NODE_MODULE,
  python_no_global_handlers: PYTHON,
  enable_nodejs_fs_module: NODE_MODULE,
  enable_nodejs_os_module: NODE_MODULE,
  python_workers_force_new_vendor_path: PYTHON,
  remove_nodejs_compat_eol: NODE_EOL,
  enable_validate_workflow_entrypoint: notApplicable(
    "Checks in Cloudflare's control plane; workerd 1.20261217.1 does not read it.",
  ),
  python_dedicated_snapshot: PYTHON,
  typescript_strip_types: OBSOLETE,
  enable_nodejs_http2_module: NODE_MODULE,
  allow_insecure_inefficient_logged_eval: EVAL,
  strip_authorization_on_cross_origin_redirect: differsAs(
    "enabled",
    "A Fetcher (`ctx.exports`, a service binding, a Durable Object's stub, `env.ASSETS.fetch()`, a Worker Loader's entrypoint, a container port's `fetch()`) follows it by date and flag (src/ws/workers-fetch.ts, `redirectPolicyOf`, `fetchThrough`): `Authorization` is dropped on a redirect to another origin from 2025-09-01, kept with `retain_authorization_on_cross_origin_redirect` or before. A Fetcher a Worker Loader passes to its loaded code follows the loader's date and flags, not the loaded code's (docs/gaps.md). The Worker's global `fetch()` follows the host's rule, which always drops it: workerd without the flag keeps it there too.",
  ),
  enhanced_error_serialization: honoured(
    [
      "src/project/compat-flags.ts#enhancedErrorSerialization",
      "src/core/error-serialization.ts#structuredCloneFor",
      "src/core/error-serialization.ts#thrownAcrossRpc",
      "src/core/handles.ts#crossedError",
      "src/v8/codec.ts#v8CodecWith",
      "src/bindings/worker-loader.ts#loadedEnhancedErrors",
    ],
    "By date (on from 2026-04-21) and flags (`legacy_error_serialization`), wherever workerd serializes an error: `structuredClone()`, Durable Object storage, V8 queue messages, WebSocket attachments, JS RPC (arguments, results, what a callee throws or its `fetch()` fails with: service bindings, Durable Object stubs, `ctx.exports`, a Worker Loader's entrypoints, RpcTargets), Workflows, and the cancel reason of a stream sent over RPC. With the flag an error keeps its type (Aggregate and Suppressed too), a custom `name` and its own properties, and loses the sender's stack across RPC; without it V8's encoding keeps the type by name, the message, the stack and the cause, and a thrown error is rebuilt from its description (`Error: MyError: m`). A Worker Loader's code follows its own date and flags. The few exceptions are in docs/gaps.md (`new RpcStub()`, other fragments and nodes, a loaded Worker's own `structuredClone()`).",
  ),
  enable_email_sending_queuing: notApplicable("`send_email` bindings are not in CellB."),
  remove_nodejs_compat_eol_v22: NODE_EOL,
  remove_nodejs_compat_eol_v23: NODE_EOL,
  remove_nodejs_compat_eol_v24: NODE_EOL,
  enable_nodejs_console_module: NODE_MODULE,
  enable_nodejs_vm_module: NODE_MODULE,
  enable_nodejs_perf_hooks_module: NODE_MODULE,
  enable_global_performance_classes: honoured(
    [
      "src/project/worker-globals-flags.ts#workerGlobalsFlagsOf",
      "src/project/worker-globals-flags.ts#hiddenGlobalsOf",
      "src/project/workers-global-names.ts#PERFORMANCE_CLASS_NAMES",
    ],
    "By date and flag: with it, or `enable_nodejs_perf_hooks_module` (both implied by nodejs_compat from 2026-03-17), Worker code has `Performance`, `PerformanceEntry`, `PerformanceMark`, `PerformanceMeasure`, `PerformanceResourceTiming`, `PerformanceObserver` and `PerformanceObserverEntryList` (the host's), without both none; `EventCounts`, which workerd never has, is never a global. As every substituted global, by its bare name and through the global object; a site's modules get the bare names only, and `\"PerformanceMark\" in globalThis` is the realm's. The `performance` object stays the host's whatever the flags: workerd's has only `now()` and `timeOrigin` without them (docs/gaps.md). Code a Worker Loader loads does not follow its own date and flags for them (statewalker/cellb.dev#350).",
  ),
  enable_nodejs_domain_module: NODE_MODULE,
  enable_nodejs_v8_module: NODE_MODULE,
  enable_nodejs_tty_module: NODE_MODULE,
  enable_nodejs_punycode_module: NODE_MODULE,
  enable_nodejs_cluster_module: NODE_MODULE,
  enable_nodejs_child_process_module: NODE_MODULE,
  enable_nodejs_worker_threads_module: NODE_MODULE,
  enable_nodejs_stream_wrap_module: NODE_MODULE,
  enable_nodejs_wasi_module: NODE_MODULE,
  enable_nodejs_dgram_module: NODE_MODULE,
  enable_nodejs_inspector_module: NODE_MODULE,
  enable_nodejs_trace_events_module: NODE_MODULE,
  enable_nodejs_readline_module: NODE_MODULE,
  enable_nodejs_repl_module: NODE_MODULE,
  enable_nodejs_sqlite_module: NODE_MODULE,
  enable_ctx_exports: differsAs(
    "enabled",
    "`ctx.exports` (and a Durable Object's `ctx.exports`) is always there (core/runtime.ts); workerd without the flag has none.",
  ),
  enable_python_external_sdk: PYTHON,
  enable_fast_jsg_struct: differs(
    false,
    "CellB's API results are its own objects: whether an absent optional field is omitted or `undefined` follows each implementation, not this flag.",
  ),
  cache_reload_enabled: CACHE_MODES,
  enable_streams_nodejs_v24_compat: differs(
    true,
    "On Node `node:stream` is the host's own whatever the flag: Node.js 22's, without the v24 changes (as without the flag), or Node.js 24's, with them (as with it, which no date turns on in workerd); in Chromium it is what CellB's browser bundler resolves.",
  ),
  python_check_rng_state: PYTHON,
  immutable_api_prototypes: differsAs(
    "disabled",
    "The API classes' prototypes stay mutable; workerd with the flag makes them immutable.",
  ),
  fetch_iterable_type_support: honoured(
    ["src/project/compat-flags.ts#requestPolicyOf", "src/ws/workers-fetch.ts#bodyValue"],
    "By date and flag (on from 2026-02-19), as workerd's `Request`, `Response` and `fetch()` read a body: with it an iterable or async iterable that is no string, buffer, stream, Blob, FormData or URLSearchParams (an Array, a Set, a generator) is a stream of its values, one `next()` per read, a promise awaited, no `Content-Type`, `return()` called when the stream is cancelled, and a request with such a body is not sent again by a redirect; without it any such object is its text (`[object AsyncGenerator]`, `a,b` for an Array), on Node and in Chromium alike (Node's own Request reads an async iterable whatever the date). Two differences that are no flag's (docs/gaps.md): a value is read as the host reads a stream's chunks (an ArrayBuffer, a DataView, a string: workerd reads the first two as bytes, refuses a string with `TypeError: This ReadableStream did not return bytes.` when the body is read and sends its UTF-8 when it is sent; the host refuses all three), and Chromium's `fetch()` streams a request body only over HTTP/2.",
  ),
  env_module_nullable_support: differs(
    false,
    "CellB does not read it: `env` and `exports` of `cloudflare:workers` are CellB's own (core/runtime.ts), which hold no per-context null or undefined override.",
  ),
  precise_timers: differsAs(
    "enabled",
    "`Date.now()` and `performance.now()` advance while code runs (the host's clocks); workerd's advance only between events and I/O (with the flag at a 3 ms granularity).",
  ),
  fetch_iterable_type_support_override_adjustment: honoured(
    ["src/project/compat-flags.ts#requestPolicyOf", "src/ws/workers-fetch.ts#bodyIterator"],
    "By date and flag (implied by `fetch_iterable_type_support` from 2026-01-15), as workerd reads a body that is a sync iterable: with it one that is not an Array, with a `toString` or `Symbol.toPrimitive` of its own (or its class's), is its text; without it, read as an iterable. An async iterable is read either way.",
  ),
  strip_bom_in_read_all_text: standard("`text()` drops a leading UTF-8 BOM", "it is kept"),
  allow_irrevocable_stub_storage: differsAs(
    "enabled",
    "Stubs (`ctx.exports` ones, its own and those of the Workers it binds) are stored in Durable Object storage, and `ctx.restore()` gives persistent stubs, with or without the flag (core/persistent-stub.ts); workerd without it refuses to store them.",
  ),
  rpc_params_dup_stubs: differs(
    false,
    "Within one realm a stub passed in a call's parameters is not moved (as with the flag), to a loaded Worker's isolate it is (as without it) (core/rpc-stub.ts).",
  ),
  enable_nodejs_global_timers: honoured(
    [
      "src/project/worker-globals-flags.ts#workerGlobalsFlagsOf",
      "src/project/workers-globals-module.ts#workerTimersOf",
      "src/core/workerd-timers.ts#nodeGlobalTimers",
    ],
    "By date and flag (implied by nodejs_compat from 2026-02-10, which is on by date from 2026-08-04): with it `setTimeout()`/`setInterval()` return node:timers' `Timeout` (`ref`, `unref`, `hasRef`, `refresh`, `close`, `[Symbol.dispose]`, and `[Symbol.toPrimitive]()` giving the timer's number; a callback that is no function refused with `ERR_INVALID_ARG_TYPE`, a delay past 2³¹−1 ms made 1 ms, `util.promisify(setTimeout)` timers/promises' `setTimeout()`), without it numbers (workerd's own: its TypeError, a delay of up to 100 years waited); `clearTimeout()` takes either form, a numeric string only without it. Both are over CellB's gated timers (the input gate, a callback's exception logged). On Node `node:timers` stays Node's own module, whose timers the global `clearTimeout()` clears too; in a browser `util.promisify` cannot see the timer's `promisify.custom` (the npm util package's own symbol); code a Worker Loader loads gets a new project's timers on Node and the realm's own in a browser isolate.",
  ),
  streams_no_default_auto_allocate_chunk_size: differsAs(
    "enabled",
    "A byte stream has `autoAllocateChunkSize` only when given (the host's streams); workerd without the flag defaults it to 4096, so every read of a byte stream gets a `byobRequest`.",
  ),
  python_workflows_implicit_dependencies: PYTHON,
  require_returns_default_export: differs(
    false,
    "Legacy module registry only (new_module_registry ignores it). workerd's `require()` of an ES module gives its `default` when it exports `__cjsUnwrapDefault` true, else its `module.exports` export, else (`createRequire()`) with the flag its `default` (a mutable copy of the namespace when it has none), without it the namespace; a CommonJS module's own `require()` gives the `default` under export_commonjs_default. In a workerd serve project (one bundled module) only the `require()` of `node:module`'s `createRequire()` shows it, for a built-in or the bundle itself: CellB's is workerd's, by date and flags, on Node, in browser bundles and on sites (src/project/workerd-require.ts), and a Worker Loader's CommonJS module's `require()` of an ES module too (bindings/cjs-module.ts). The `require()` of `createRequire()` in a Worker Loader's code is the host's: on Node, Node's own (a built-in's CommonJS object, as with the flag; `cloudflare:*` cannot be required); in Chromium, the polyfill registry's entries.",
  ),
  python_request_headers_preserve_commas: PYTHON,
  queue_expose_error_codes: honoured(
    ["src/bindings/queue-workerd.ts#queueCompat"],
    "By date and flags: a queue operation's error carries its code and cause.",
  ),
  text_decoder_replace_surrogates: standard(
    "the UTF-16 `TextDecoder` replaces a lone surrogate with U+FFFD",
    "it is kept",
  ),
  containers_pid_namespace: differs(
    false,
    "CellB does not set a container's PID namespace: the host's container engine decides (`@statewalker/cellb-containers`).",
  ),
  delete_all_deletes_alarm: honoured(
    ["src/project/wrangler.ts#deleteAllDeletesAlarm"],
    "By date and flags: `storage.deleteAll()` also deletes the object's alarm, or keeps it.",
  ),
  unhandled_rejection_after_microtask_checkpoint: standard(
    "`unhandledrejection` is dispatched once the microtask checkpoint is over",
    "it can fire for a promise handled a few ticks later",
  ),
  text_decoder_cjk_decoder: differs(
    true,
    "`TextDecoder` is the host's: Node.js 22's (ICU) gives `\"\"` for Big5-HKSCS bytes such as `87 40` where workerd gives `䏰` (both modes alike for those bytes); Chromium's follows the Encoding standard.",
  ),
  websocket_close_reason_byte_limit: honoured(
    ["src/project/wrangler.ts#webSocketFlagsOf"],
    "By date and flags: `close()` refuses a reason of more than 123 UTF-8 bytes.",
  ),
  enable_version_api: notApplicable("`ctx.version` is not in CellB."),
  websocket_standard_binary_type: honoured(
    ["src/project/wrangler.ts#webSocketFlagsOf", "src/ws/server.ts#workersWebSocketWithin"],
    "By date (on from 2026-03-17) and flags: a WebSocketPair's ends and `new WebSocket()` clients start with `binaryType` `blob`, or `arraybuffer`. (A hibernated object's `webSocketMessage()` gets an ArrayBuffer either way, as on workerd.)",
  ),
  writable_stream_spec_compliant_writer: standard(
    "a `WritableStream` writer locks and releases as the standard says",
    "its original lock and release behaviour",
  ),
  encoder_stream_spec_compliant_backpressure: standard(
    "`TextEncoderStream`/`TextDecoderStream` start with backpressure (readable high water mark 0)",
    "a high water mark of 1",
  ),
  spec_compliant_property_attributes: differsAs(
    "enabled",
    "The host's classes follow Web IDL (constructor and method `length`, accessor names, constants); workerd without the flag gives `length` 0 and nameless accessors.",
  ),
  workflows_preserve_non_retryable_error_message: honoured(
    ["src/bindings/workflows.ts#engineFlags"],
    "By date and flags, handed to workerd's own Workflows engine: a `NonRetryableError` keeps its message.",
  ),
  web_socket_auto_reply_to_close: honoured(
    [
      "src/project/wrangler.ts#webSocketFlagsOf",
      "src/ws/server.ts#webSocketPairClass",
      "src/ws/server.ts#CfWebSocket",
      "src/project/worker-globals-flags.ts#workerGlobalsFlagsOf",
    ],
    "By date and flag: a WebSocketPair end that `accept()` gives no `allowHalfOpen` replies to a close frame by itself and is CLOSED in its `close` event, or, without the flag, is half-open as workerd's: CLOSING in its `close` event, still able to send, its own `close()` the reply. `accept({ allowHalfOpen })` decides either way (any value but `undefined`, by its truthiness, as JSG's). A hibernatable end (`ctx.acceptWebSocket()`) never replies by itself, whatever the date, as workerd's. `new WebSocket()` clients are the host's, which reply by themselves (as with the flag).",
  ),
  enable_ctx_version_metadata: notApplicable("`ctx.version` is not in CellB."),
  no_resizable_array_buffer_in_blob: differs(
    false,
    "A `Blob` of a resizable ArrayBuffer is the host's: Node takes it (as without the flag), Chromium refuses it (as with it).",
  ),
  diagnostics_channel_has_subscribers_getter: standard(
    "`Channel.hasSubscribers` is a getter (Node's own module; CellB's polyfill in Chromium)",
    "a method",
  ),
  workflows_step_rollback: UNREAD,
  python_process_pth_files: PYTHON,
  throw_on_not_implemented_tls_options: differs(
    false,
    "On Node `node:tls` is Node's own, which implements those options (nothing throws); in Chromium it is what CellB's browser bundler resolves.",
  ),
  auto_grpc_convert: FL,
  python_workers_20260610: PYTHON,
  enable_nodejs_inspector_local_dev: differs(
    false,
    "On Node `node:inspector` is Node's own, whose `Session` works whatever the flag; in Chromium it is what CellB's browser bundler resolves.",
  ),
  d1_binding_jsrpc: notApplicable(
    "It changes how workerd reaches the D1 service; CellB's D1 runs in process.",
  ),
  workflows_bindings_rpc: OBSOLETE,
  typescript_implemented_streams: differs(
    false,
    "CellB's streams are the host's (Node's, Chromium's), neither of workerd's implementations.",
  ),
  expose_draining_reader: notApplicable("`ReadableStreamDrainingReader` is not in CellB."),
  workflows_enable_fast_engine_creation: UNREAD,
  wasm_memory_discard: OBSOLETE,
  python_workers_314: PYTHON,
  spec_compliant_dispatch_exceptions: honoured(
    [
      "src/project/compat-flags.ts#dispatchExceptionPolicyOf",
      "src/bindings/loaded-worker-events.ts#loadedWorkerEvents",
      "src/core/dispatch-exceptions.ts#workerEventGlobals",
      "src/core/dispatch-exceptions.ts#workerDispatch",
      "src/ws/server.ts#CfWebSocket",
    ],
    "By date and flag, on Node and in browsers: the listeners Worker code adds to its `EventTarget`s, `AbortController`/`AbortSignal`s (a Request's `signal` too), `MessageChannel` ports, WebSockets and global scope are wrapped, so that what one throws is the Worker's, never the host's (Node rethrew it as an uncaught exception of the process, which ended it). With the flag it is reported as workerd's global scope reports it (a non-cancelable `error` ErrorEvent at the global, message `Uncaught …`, then one line on the host's stderr; `reportError()` does the same) and the other listeners run; without it the first one ends the dispatch and propagates out of `dispatchEvent()` or `abort()` (the signal's dependents aborted, their listeners not run), or, from the runtime's own dispatches, is logged. As workerd's: a listener returning `true` cancels the event; a WebSocket whose `message` listener threw fails (an `error` event, the peer's end closed with 1006, no `close` event, later sends dropped but counted in `bufferedAmount`); a MessagePort dispatches the exception as `messageerror` (without the flag, as a second `message`); `unhandledrejection` and `rejectionhandled` propagate whatever the flag. Code a Worker Loader loads follows its own date and flags, its exceptions reported at its own global scope, in an isolate and, on Node, in the project's realm; in a browser realm without an isolate, and in a Durable Object class it exports, it gets the policy of the Worker whose event runs it (docs/gaps.md).",
  ),
  auto_inject_python_workers: PYTHON,
  durable_object_io_tasks_prevent_eviction: UNREAD,
  webcrypto_modern_algorithms: differs(
    true,
    "Web Crypto is the host's whatever the flag, which no date turns on in workerd: Node.js 22's has none of ML-KEM, ML-DSA, ChaCha20-Poly1305, the SHA-3 digests or `SubtleCrypto.supports()` (as without the flag), but Chromium's (158) has ML-KEM, ML-DSA, ChaCha20-Poly1305 and `SubtleCrypto.supports()` (no SHA-3 digest), and Node.js 24.7 and later add them (its changelog; not probed).",
  ),
  wasm_esm_integration_builtins: differsAs(
    "disabled",
    "A Wasm module is compiled without the js-string builtins.",
  ),
  pipe_to_backward_propagation: standard(
    "`pipeTo()`/`pipeThrough()` propagate the destination's errors and closure backward",
    "a pipe can resolve, or never settle, when the destination errors",
  ),
  cache_option_preserves_cache_control: honoured(
    ["src/project/compat-flags.ts#requestPolicyOf", "src/ws/workers-fetch.ts#cfBlobOf"],
    "By date and flag: from 2026-11-17 a request's `cache` mode leaves the `cf` a Fetcher's far side reads without `cacheControl`; before (or with `cache_option_overrides_cache_control`) `no-store` and `no-cache` set it to the mode, unless the `cf` has one. (`fetch()` to the internet sends no `cf` in CellB, nor does `workerd serve`'s internet service read one.)",
  ),
  durable_object_snapshots: notApplicable(
    "`storage.snapshot()` and `onNextSessionRestore()` are not in CellB.",
  ),
  connect_handler_starttls: notApplicable(
    "`connect()` handlers (inbound sockets) are not in CellB.",
  ),
  offpeak_location_hint: differsAs(
    "enabled",
    "A Durable Object's `locationHint` is taken whatever it is (CellB places objects nowhere); workerd without the flag refuses `offpeak`.",
  ),
  python_shared_standard_library: PYTHON,
  wasm_source_url_support: differsAs(
    "disabled",
    "A Wasm module's stack frames name it `wasm://wasm/<hash>` (V8's default).",
  ),
  temporal: {
    ...differs(
      true,
      "Node.js 22 and 24 have no `Temporal`, and CellB adds none (a polyfill is a large dependency), so a new project has none on Node. In Chromium Worker code gets Chromium's (158 has it) by the flag, as workerd gives one from 2026-12-01 (`no_temporal` turns it off): none before it, by its bare name, `globalThis.Temporal` and `self.Temporal` in a bundle (worker-globals-flags.ts's `hiddenGlobalsOf`), by its bare name only on a site; `Date.prototype.toTemporalInstant` stays Chromium's whatever the date.",
    ),
    issue: 584,
  },
  python_zstd_snapshot: PYTHON,
  nodejs_process_version_24: honoured(
    [
      "src/project/compat-flags.ts#processVersionOf",
      "src/node-compat/process-version.ts#workerdProcessVersion",
      "src/project/node-project.ts#ownProcess",
    ],
    "By date and flag: Worker code's `process` (the global, `globalThis.process` and `node:process`) reports workerd's Node.js version for the project's flags, not the host's: `v24.22.2` (`process.versions.node` `24.22.2`, every other component of `versions` empty) with it (on from 2026-11-24), `v22.23.4` without it, and neither `version` nor `versions` before `enable_nodejs_process_v2`. On Node a bundle's `process` is a view of the host's real one with these (and, for a fragment host's projects, its own `env`); a browser's is CellB's own. Code a Worker Loader loads into an isolate on Node reads its thread's real `process`.",
  ),
  r2_binding_jsrpc: notApplicable(
    "It changes how workerd reaches the R2 service; CellB's R2 runs in process.",
  ),
  rpc_dispose_cancels_call: differsAs(
    "disabled",
    "Disposing a pending RPC promise does not cancel the call (core/rpc-stub.ts).",
  ),
  expose_serialization_test_class: notApplicable("`CloneableTestBox` is not in CellB."),
  python_dedicated_snapshot_keep_import_caches: PYTHON,
  websocket_standard_url_and_extensions: differs(
    false,
    "CellB does not read it: a client `WebSocket`'s `url`, `protocol` and `extensions` are the host's (WHATWG URL parsing, `\"\"` for none), as with the flag; a WebSocketPair end's `url` and `protocol` are null.",
  ),
  fetch_invalid_response_type_error: differsAs(
    "enabled",
    "`fetch()` rejects an unparsable response, or a connection that fails, with the host's TypeError (`fetch failed` on Node); workerd rejects with an Error (a TypeError with the flag) whose message names the cause.",
  ),
  connect_handler_immediate_tls: notApplicable(
    "`connect()` handlers (inbound sockets) are not in CellB.",
  ),
  udp_ingress: honoured(
    [
      "src/project/wrangler.ts#socketFlagsOf",
      "src/project/cloudflare-sockets.ts#connectWithin",
      "src/project/worker-globals-flags.ts#workerGlobalsFlagsOf",
    ],
    "By date and flag: `connect()`'s socket (workerd's `Socket`, its members on its prototype) gives `protocol` (`tcp`, the `protocol` option ignored without udp_egress) from 2026-12-16 or with the flag (`experimental` too), none with `no_udp_ingress` or before. CellB has no `connect()` handler (socket ingress), which the flag also enables in workerd.",
  ),
  fetch_redirect_error: honoured(
    ["src/ws/workers-fetch.ts#redirectPolicyOf", "src/ws/workers-fetch.ts#requestClassOf"],
    'By date and flag: from 2026-12-22 (or with the flag) a `Request` takes `redirect: "error"` and a Fetcher or `fetch()` then refuses every redirect (`Received a redirect response with redirect mode set to "error".`); before, `redirect: "error"` is refused as workerd refuses it (`TypeError: Invalid redirect value. Use "follow" or "manual". …`).',
  ),
  webcrypto_ed25519_spec_verify: differsAs(
    "enabled",
    "Ed25519 `verify()` of a signature that is not 64 bytes gives false (the host's); workerd without the flag rejects (`DOMException: Invalid Ed25519 signature length`).",
  ),
  internal_new_http_client: notApplicable(
    "`internalNewHttpClient()` of `cloudflare:sockets` is not in CellB.",
  ),
  import_defer: notApplicable(
    "Deferred module evaluation is not in CellB (its bundler refuses `import defer`).",
  ),
  blob_string_parts_usvstring: standard(
    "a `Blob`'s string parts are converted as USVString (a lone surrogate becomes U+FFFD; docs/gaps.md)",
    "a lone surrogate is kept as WTF-8 (`ED A0 80`)",
  ),
  node_events_args_standard: differs(
    false,
    "On Node `node:events` is Node's own (it checks, as with the flag); in Chromium it is npm `events`, which does not check (as without it).",
  ),
  node_assert_loose_equality: standard(
    "`node:assert`'s `equal()` and `deepEqual()` are loose (Node's own; npm `assert` in Chromium)",
    "they are strict",
  ),
  zlib_string_utf8_standard: differs(
    false,
    "On Node `node:zlib` is Node's own (UTF-8, as with the flag); in Chromium it is what CellB's browser bundler resolves.",
  ),
  udp_egress: notApplicable(
    'UDP sockets (`connect(address, { protocol: "udp" })`) are not in CellB.',
  ),
};
