/**
 * workerd's `import.meta` for a project's modules (statewalker/cellb.dev#274). `workerd serve`
 * bundles a project into one module, `index.js` (server/cli/wrangler.rs), so every module of it
 * sees the `import.meta` of that one, as the modules of a CellB bundle share the bundle's:
 *
 * - with the new module registry (`new_module_registry`, on from compatibility date 2026-11-17;
 *   off for `python_workers`, io/features.h's `isNewModuleRegistryEnabled`), an object with no
 *   prototype holding `main`, `url`, `filename`, `dirname` and `resolve`, in that order
 *   (jsg/modules-new.c++'s `importMeta`): `true`, `file:///bundle/index.js`, `/bundle/index.js`,
 *   `/bundle` and workerd's resolver;
 * - with the legacy one, an empty object with no prototype (V8's own: jsg/modules.c++ sets none).
 *
 * The host reshapes the real `import.meta` of the code (the bundle's, or a site module's) in
 * place, so that V8 names it in its messages as workerd's V8 does (`(intermediate
 * value).resolve is not a function`).
 */

/** The module `workerd serve` makes of a bundled project. */
export const BUNDLE_MODULE = { url: "file:///bundle/index.js", main: true } as const;

/** The bare names workerd's Node.js compatibility maps to `node:<name>` (jsg/util.c++). */
export const NODEJS_BUILTINS: ReadonlySet<string> = new Set(
  (
    "_http_agent _http_client _http_common _http_incoming _http_outgoing _http_server " +
    "_stream_duplex _stream_passthrough _stream_readable _stream_transform _stream_wrap " +
    "_stream_writable _tls_common _tls_wrap assert assert/strict async_hooks buffer " +
    "child_process cluster console constants crypto dgram diagnostics_channel dns dns/promises " +
    "domain events fs fs/promises http http2 https inspector inspector/promises module net os " +
    "path path/posix path/win32 perf_hooks process punycode querystring readline " +
    "readline/promises repl sqlite stream stream/consumers stream/promises stream/web " +
    "string_decoder sys timers timers/promises tls trace_events tty url util util/types v8 vm " +
    "wasi worker_threads zlib"
  ).split(" "),
);

/** jsg/util.c++'s `checkNodeSpecifier`: the `node:` specifier a Node.js built-in resolves to. */
export function nodeSpecifierOf(specifier: string): string | undefined {
  // `sys` is the old name of `util`.
  if (specifier === "sys" || specifier === "node:sys") return "node:util";
  if (NODEJS_BUILTINS.has(specifier)) return `node:${specifier}`;
  return specifier.startsWith("node:") ? specifier : undefined;
}

/** Whether workerd loads the modules of a Worker with these compiled flags through its new registry. */
export function usesNewModuleRegistry(flags: ReadonlySet<string>): boolean {
  return flags.has("new_module_registry") && !flags.has("python_workers");
}

/**
 * workerd's `import.meta.resolve` of a module at `url` (modules-new.c++'s `ImportMetaResolve`):
 * `new URL(specifier, url).href` of its argument as a string, a Node.js built-in first mapped to
 * its `node:` name under Node.js compatibility (`nodejs_compat_v2`, as jsg's
 * `isNodeJsCompatEnabled` reads it). As a function made in C++, it has no name and length 0.
 */
function resolverOf(url: string, nodeCompat: boolean): (...args: unknown[]) => string {
  const resolve = (...args: unknown[]): string => {
    if (args.length < 1) throw new TypeError("import.meta.resolve requires a specifier argument");
    // ToString, which throws for a Symbol as V8's does.
    let specifier = `${args[0]}`;
    if (nodeCompat) specifier = nodeSpecifierOf(specifier) ?? specifier;
    let href: string;
    try {
      href = new URL(specifier, url).href;
    } catch {
      throw new TypeError(`Invalid module specifier: ${specifier}`);
    }
    return href;
  };
  Object.defineProperty(resolve, "name", { value: "" });
  return resolve;
}

/**
 * Makes `meta`, the `import.meta` of a module of a Worker whose compiled compatibility flags are
 * `flags`, workerd's: every key it had removed (the host's `url`, `resolve`, Node's `dirname`…),
 * no prototype, then workerd's properties for the new registry, as data properties created in
 * workerd's order. `module` is the module workerd would name (default: `workerd serve`'s bundle).
 */
export function workerdImportMeta(
  meta: object,
  flags: ReadonlySet<string>,
  module: { url: string; main: boolean } = BUNDLE_MODULE,
): void {
  for (const key of Reflect.ownKeys(meta)) Reflect.deleteProperty(meta, key);
  if (Object.getPrototypeOf(meta) !== null) Object.setPrototypeOf(meta, null);
  if (!usesNewModuleRegistry(flags)) return;
  const define = (key: string, value: unknown) =>
    Object.defineProperty(meta, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  define("main", module.main);
  define("url", module.url);
  const url = new URL(module.url);
  // `filename` and `dirname` only for a file: URL; the directory without its trailing slash,
  // but for the root's.
  if (url.protocol === "file:") {
    const pathname = url.pathname;
    const slash = pathname.lastIndexOf("/");
    define("filename", pathname);
    define("dirname", slash > 0 ? pathname.slice(0, slash) : pathname.slice(0, 1));
  }
  define("resolve", resolverOf(module.url, flags.has("nodejs_compat_v2")));
}

/**
 * What makes the `import.meta` of module `name` of a Worker Loader's code workerd's, as each
 * loaded module has its own (statewalker/cellb.dev#559): at `file:///bundle/<name>`, `main` for
 * the code's main module alone, by the code's own compiled flags.
 */
export function loadedImportMetaShaper(
  flags: ReadonlySet<string>,
  mainModule: string,
): (meta: object, name: string) => void {
  return (meta, name) =>
    workerdImportMeta(meta, flags, {
      url: new URL(name, "file:///bundle/").href,
      main: name === mainModule,
    });
}

/**
 * The function a host gives a bundle or a site's modules to make their `import.meta` workerd's
 * (`importMeta` of the realm's `__cellsGlobals`, or of the bundle's own table on Node).
 */
export function importMetaShaper(flags: ReadonlySet<string>): (meta: object) => void {
  return (meta) => workerdImportMeta(meta, flags);
}

/**
 * What a module for a browser realm runs first (a bundle's banner, a site module's prefix): its
 * `import.meta` made workerd's by the host that runs it (`__cellsGlobals.importMeta`, set by
 * browser-host.ts and node-load.ts); left as it is by any other host.
 */
export const IMPORT_META_PRELUDE = "globalThis.__cellsGlobals?.importMeta?.(import.meta);";
