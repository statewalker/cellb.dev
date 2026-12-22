/**
 * What a dynamic `import()` the bundler left to run time gets, as workerd answers it
 * (statewalker/cellb.dev#557): a module of the Worker, a built-in module workerd registers for
 * the Worker's compiled flags, or workerd's error. With the legacy registry, jsg/modules.h's
 * `dynamicImportCallback`: the specifier as a kj::Path from the referrer's directory (`node:`,
 * `cloudflare:` and `workerd:` ones as they are), `No such module "<path>".` when nothing has
 * that name, `No such module "<specifier>"` when kj refuses the path (`..` out of the root). With
 * the new one (`new_module_registry`), modules-new.c++'s `dynamicImportModuleCallback`: the
 * specifier as a URL against the referrer's (`file:///bundle/<name>`), `Module not found: <URL>`,
 * or `TypeError: Invalid module specifier: <specifier>` when it is no URL. Under
 * `nodejs_compat_v2` a Node.js built-in's bare name is its `node:` one first, as jsg's
 * `checkNodeSpecifier`. It never throws: a specifier that is no string (a Symbol) rejects too.
 */
import { kjPath } from "../bindings/kj-path.js";
import { NODEJS_BUILTINS, nodeSpecifierOf, usesNewModuleRegistry } from "./import-meta.js";

/** What a host gives the Worker's dynamic imports. */
export interface DynamicImportHost {
  /** The names of the Worker's modules (`index.js`, the one module of a bundle). */
  modules: Iterable<string>;
  /** The namespace of the Worker's module of that name. */
  load(name: string): Promise<unknown>;
  /** A built-in module workerd registers for the Worker's flags (`node:path`, `cloudflare:workers`). */
  builtin(specifier: string): Promise<unknown>;
}

const CLOUDFLARE_MODULES = new Set([
  "cloudflare:email",
  "cloudflare:sockets",
  "cloudflare:workers",
  "cloudflare:workflows",
]);

/** The Node.js modules workerd registers only with a flag of their own (api/node/node.h). */
const NODE_MODULE_FLAGS: Record<string, string> = {
  "node:fs": "enable_nodejs_fs_module",
  "node:http": "enable_nodejs_http_modules",
  "node:https": "enable_nodejs_http_modules",
  "node:_http_agent": "enable_nodejs_http_modules",
  "node:_http_client": "enable_nodejs_http_modules",
  "node:_http_common": "enable_nodejs_http_modules",
  "node:_http_incoming": "enable_nodejs_http_modules",
  "node:_http_outgoing": "enable_nodejs_http_modules",
  "node:_http_server": "enable_nodejs_http_server_modules",
  "node:os": "enable_nodejs_os_module",
  "node:http2": "enable_nodejs_http2_module",
  "node:console": "enable_nodejs_console_module",
  "node:vm": "enable_nodejs_vm_module",
  "node:perf_hooks": "enable_nodejs_perf_hooks_module",
  "node:domain": "enable_nodejs_domain_module",
  "node:child_process": "enable_nodejs_child_process_module",
  "node:v8": "enable_nodejs_v8_module",
  "node:tty": "enable_nodejs_tty_module",
  "node:punycode": "enable_nodejs_punycode_module",
  "node:cluster": "enable_nodejs_cluster_module",
  "node:worker_threads": "enable_nodejs_worker_threads_module",
  "node:_stream_wrap": "enable_nodejs_stream_wrap_module",
  "node:wasi": "enable_nodejs_wasi_module",
  "node:dgram": "enable_nodejs_dgram_module",
  "node:inspector": "enable_nodejs_inspector_module",
  "node:inspector/promises": "enable_nodejs_inspector_module",
  "node:trace_events": "enable_nodejs_trace_events_module",
  "node:readline": "enable_nodejs_readline_module",
  "node:readline/promises": "enable_nodejs_readline_module",
  "node:repl": "enable_nodejs_repl_module",
  "node:sqlite": "enable_nodejs_sqlite_module",
};

/**
 * Whether workerd registers the built-in module `name` for a Worker with these compiled flags:
 * the `cloudflare:` modules; `node:process` (redirected to its implementation whatever the
 * flags); the Node.js modules under `nodejs_compat` or `nodejs_compat_v2`, some only with a flag
 * of their own (api/node/node.h), or `node:async_hooks` alone under `nodejs_als`.
 */
export function registersBuiltinModule(name: string, flags: ReadonlySet<string>): boolean {
  if (CLOUDFLARE_MODULES.has(name) || name === "node:process") return true;
  if (!name.startsWith("node:")) return false;
  if (!flags.has("nodejs_compat") && !flags.has("nodejs_compat_v2"))
    return name === "node:async_hooks" && flags.has("nodejs_als");
  const bare = name.slice("node:".length);
  // `sys` is a name of `util` only (checkNodeSpecifier); `node:test` has no bare name.
  if (bare === "sys" || (!NODEJS_BUILTINS.has(bare) && bare !== "test")) return false;
  const flag = NODE_MODULE_FLAGS[name];
  return flag === undefined || flags.has(flag);
}

/** The built-in modules workerd registers for a Worker with these compiled flags (registersBuiltinModule). */
export function registeredBuiltinModules(flags: ReadonlySet<string>): string[] {
  return [...CLOUDFLARE_MODULES, ...[...NODEJS_BUILTINS, "test"].map((n) => `node:${n}`)].filter(
    (spec) => registersBuiltinModule(spec, flags),
  );
}

/**
 * What a bundle's `import()` calls left to run time are routed to (bundle-builtins.ts): the
 * realm's `globalThis.__cellsGlobals.importFrom` for a bundle for a browser realm (one project's
 * bundle, or a site's modules, per realm), set by its host with bundleImportFrom.
 */
export const BUNDLE_IMPORT_PRELUDE =
  "const __cellbImport = (s) => (globalThis.__cellsGlobals?.importFrom ?? ((u) => import(u)))(s);";

/** What a bundle's routed `import()` calls are made to call (BUNDLE_IMPORT_PRELUDE). */
export const BUNDLE_IMPORT = "__cellbImport";

/** A bundle's own built-in modules, by specifier (bundle-builtins.ts). */
export type BuiltinTable = Record<string, () => Promise<unknown>>;

/**
 * The `importFrom` a host gives a bundle for a browser realm, or a site's modules, in
 * `__cellsGlobals` (BUNDLE_IMPORT_PRELUDE): the dynamic `import()` of workerd serve's one module
 * `index.js` (`self`, the bundle, or a site's main module), its built-in modules the bundle's
 * own instances where it has them (`own`: a static import of each in the bundle, which the
 * bundle publishes, bundle-builtins.ts), else `builtin`'s.
 */
export function bundleImportFrom(
  flags: ReadonlySet<string>,
  self: () => Promise<unknown>,
  builtin: (specifier: string) => Promise<unknown>,
  own: () => BuiltinTable | undefined = () => undefined,
): (specifier: unknown) => Promise<unknown> {
  const resolve = workerdDynamicImport(flags, {
    modules: ["index.js"],
    load: self,
    builtin: (spec) => {
      const instance = own()?.[spec];
      return instance ? instance() : builtin(spec);
    },
  });
  // `import(specifier, options)`: workerd's resolution reads the specifier alone.
  return (specifier) => resolve(specifier);
}

/** The namespace of the ES module `source`, imported once per text (a `data:` URL, as any realm imports one). */
export function importModuleSource(source: string): Promise<unknown> {
  return import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(source)}`);
}

const VALUE_KEYS = new WeakMap<object, string>();

/**
 * A module of a host registry's entry `value` (a site's `__webrunHostRegistry`), as its static
 * imports see it (webrun-modules' proxies): `default` the value, a named export for each key.
 * One module per value.
 */
export function importValueModule(value: object): Promise<unknown> {
  const g = globalThis as Record<string, unknown>;
  g.__cellsModuleValues ??= {};
  const values = g.__cellsModuleValues as Record<string, object>;
  let key = VALUE_KEYS.get(value);
  if (key === undefined) {
    key = `v${Object.keys(values).length}`;
    values[key] = value;
    VALUE_KEYS.set(value, key);
  }
  const q = JSON.stringify;
  return importModuleSource(
    [
      `const m = globalThis.__cellsModuleValues[${q(key)}];`,
      "export default m;",
      ...Object.keys(value)
        .filter((k) => k !== "default")
        .map((k, i) => `const n${i} = m[${q(k)}]; export { n${i} as ${q(k)} };`),
    ].join("\n"),
  );
}

const VALUE_NAMESPACES = new WeakMap<object, object>();

/**
 * The namespace of importValueModule's module of `value`, synchronously (for `require()`,
 * workerd-require.ts): `default` the value, its keys. One per value.
 */
export function valueNamespace(value: object): object {
  let ns = VALUE_NAMESPACES.get(value);
  if (!ns) {
    const m = value as Record<string, unknown>;
    ns = { default: value };
    for (const k of Object.keys(m)) if (k !== "default") (ns as Record<string, unknown>)[k] = m[k];
    VALUE_NAMESPACES.set(value, ns);
  }
  return ns;
}

/** The base URL of a Worker's modules under the new registry. */
const BUNDLE = "file:///bundle/";

/** A module's id in the new registry: its URL without query and fragment. */
function urlId(url: URL): string {
  return url.href.replace(/[?#].*$/, "");
}

/** What a specifier names (workerdModuleResolver): one of the Worker's modules, or a built-in. */
export type ResolvedModule = { module: string } | { builtin: string };

/**
 * Where workerd's dynamic `import()` of a Worker with these compiled flags leads, from the module
 * `referrer` (`index.js`, the one module of a bundle, by default), among the Worker's modules
 * `names`; throws workerd's error for what names nothing (workerdDynamicImport).
 */
export function workerdModuleResolver(
  flags: ReadonlySet<string>,
  names: Iterable<string>,
): (specifier: unknown, referrer?: string) => ResolvedModule {
  const newRegistry = usesNewModuleRegistry(flags);
  const nodeNames = flags.has("nodejs_compat_v2");
  // Each module by its id in the registry: its URL (without query and fragment), or its kj::Path.
  const ids = new Map<string, string>();
  for (const name of names)
    ids.set(newRegistry ? urlId(new URL(name, BUNDLE)) : (kjPath([], name) ?? name), name);
  return (specifier, referrer = "index.js") => {
    // ToString, which throws for a Symbol as V8's does.
    let spec = `${specifier}`;
    if (newRegistry) {
      if (nodeNames) spec = nodeSpecifierOf(spec) ?? spec;
      let url: URL;
      try {
        url = new URL(spec, new URL(referrer, BUNDLE));
      } catch {
        throw new TypeError(`Invalid module specifier: ${spec}`);
      }
      // A module is found by its URL without the query and fragment, which only the error keeps.
      const name = ids.get(urlId(url));
      if (name !== undefined) return { module: name };
      if (registersBuiltinModule(url.href, flags)) return { builtin: url.href };
      throw new Error(`Module not found: ${url.href}`);
    }
    // kj takes the specifier as a C string: it ends at a NUL.
    spec = spec.split("\0")[0];
    const raw = spec;
    if (nodeNames) spec = nodeSpecifierOf(spec) ?? spec;
    const path = /^(node|cloudflare|workerd):/.test(spec)
      ? kjPath([], spec)
      : kjPath((kjPath([], referrer) ?? referrer).split("/").slice(0, -1), spec);
    if (path === undefined) throw new Error(`No such module "${raw}"`);
    const name = ids.get(path);
    if (name !== undefined) return { module: name };
    if (registersBuiltinModule(path, flags)) return { builtin: path };
    throw new Error(`No such module "${path}".`);
  };
}

/**
 * The dynamic `import()` of a Worker with these compiled flags: `(specifier, referrer)`, the
 * referrer the importing module's name (`index.js`, the one module of a bundle, by default). It
 * never throws: what names nothing rejects with workerd's error (workerdModuleResolver).
 */
export function workerdDynamicImport(
  flags: ReadonlySet<string>,
  host: DynamicImportHost,
): (specifier: unknown, referrer?: string) => Promise<unknown> {
  const resolve = workerdModuleResolver(flags, host.modules);
  return async (specifier, referrer) => {
    const found = resolve(specifier, referrer);
    return "module" in found ? host.load(found.module) : host.builtin(found.builtin);
  };
}
