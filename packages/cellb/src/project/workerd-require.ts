/**
 * workerd's `createRequire()` of `node:module` and the `require()` it makes
 * (statewalker/cellb.dev#558): api/node/module.c++'s `ModuleUtil::createRequire`, then
 * `NewRegistryRequire` (`new_module_registry`, jsg/modules-new.c++'s `tryResolveModuleNamespace`
 * and `maybeUnwrapDefault`) or `LegacyRegistryRequire` (jsg/modules.c++'s `requireImpl`).
 *
 * New registry: the specifier as a string (Node.js built-ins by their `node:` name under
 * `nodejs_compat_v2`), a URL against the path `createRequire()` was given, a module of the Worker
 * by that URL (without its query and fragment) or a built-in workerd registers for the flags;
 * else `Module not found: <specifier>`, `TypeError: Invalid module specifier: <specifier>` for no
 * URL, and `Circular dependency when resolving module: <URL>` for a module still being
 * evaluated. An ES module gives its default when its `__cjsUnwrapDefault` export is truthy, else
 * its `module.exports` export when it has one, else a module of the Worker its namespace and a
 * built-in its default (its namespace without one); any other module (CommonJS, text, data) its
 * default.
 *
 * Legacy registry: the path given must have no query or fragment; the specifier as V8 describes a
 * value without running code (`[object Object]`), up to a NUL, then a kj::Path from the path's
 * directory (`node:`, `cloudflare:` and `workerd:` ones as they are): `Invalid specifier path:
 * <specifier>` where kj refuses it, `No such module "<path>".` where nothing has that name. An ES
 * module gives its default when its `__cjsUnwrapDefault` export is `true`, else its
 * `module.exports` export when it has one, else its namespace without
 * `require_returns_default_export`, else its default, or a copy of its namespace with no
 * prototype when it has none.
 */
import { kjPath } from "../bindings/kj-path.js";
import { createRequirePath } from "../node-compat/module.js";
import { registersBuiltinModule } from "./dynamic-import.js";
import { nodeSpecifierOf, usesNewModuleRegistry } from "./import-meta.js";

/** What a host gives `require()`: the Worker's modules and the built-ins, synchronously. */
export interface RequireHost {
  /** The names of the Worker's modules (`index.js`, the one module of a bundle). */
  modules: Iterable<string>;
  /** One of the Worker's modules: its namespace, and whether it is still being evaluated. */
  module(name: string): RequiredModule;
  /** The namespace of a built-in module workerd registers for the flags (`node:path`). */
  builtin(specifier: string): object;
}

/** A module of the Worker, as `require()` finds it (RequireHost). */
export interface RequiredModule {
  /** Its namespace, or the object a bundler made of its exports (namespaceView). */
  namespace: object;
  /** Whether its evaluation has not finished yet. */
  evaluating: boolean;
  /**
   * A module workerd makes of something other than ES module source (CommonJS, text, data, JSON,
   * wasm): `require()` gives its default, in either registry (modules-new.c++'s
   * `maybeUnwrapDefault`, module.c++'s `EXPORT_DEFAULT`).
   */
  synthetic?: boolean;
}

/** `createRequire(path)` of `node:module`, as workerd's. */
export type CreateRequire = (path: unknown) => (...args: unknown[]) => unknown;

const BUNDLE = "file:///bundle/";
const PREFIXED = /^(node|cloudflare|workerd):/;

/** A URL without its query and fragment, as the registry finds modules. */
const urlId = (url: URL) => url.href.replace(/[?#].*$/, "");

const views = new WeakMap<object, object>();

/**
 * `ns` as a module namespace: itself when it is one, else a view of the object a bundler or a
 * module runner made of a module's exports (esbuild's, vitest's) with a namespace's shape (no prototype, the exports in
 * code-unit order, `Symbol.toStringTag` "Module", not extensible, assignments refused), one per
 * object.
 */
export function namespaceView(ns: object): object {
  // A module runner's namespace objects (vitest's) are tagged so too, but stay extensible.
  if (Object.prototype.toString.call(ns) === "[object Module]" && !Object.isExtensible(ns))
    return ns;
  const cached = views.get(ns);
  if (cached) return cached;
  const source = ns as Record<string, unknown>;
  const target = Object.create(null);
  for (const name of Object.keys(ns).sort())
    Object.defineProperty(target, name, { writable: true, enumerable: true, configurable: false });
  Object.defineProperty(target, Symbol.toStringTag, { value: "Module" });
  Object.preventExtensions(target);
  const own = (t: object, k: PropertyKey) => typeof k === "string" && Object.hasOwn(t, k);
  const view = new Proxy(target, {
    get: (t, k) => (own(t, k) ? source[k as string] : t[k]),
    getOwnPropertyDescriptor: (t, k) =>
      own(t, k)
        ? { value: source[k as string], writable: true, enumerable: true, configurable: false }
        : Reflect.getOwnPropertyDescriptor(t, k),
    set: () => false,
    defineProperty: () => false,
    deleteProperty: (t, k) => !Reflect.has(t, k),
    setPrototypeOf: (_t, p) => p === null,
  });
  views.set(ns, view);
  return view;
}

const copies = new WeakMap<object, object>();

/** The legacy registry's copy of a namespace without a default (`createMutableModuleExports`). */
function mutableCopy(ns: object): object {
  const cached = copies.get(ns);
  if (cached) return cached;
  const view = namespaceView(ns) as Record<PropertyKey, unknown>;
  const copy: Record<PropertyKey, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(view)) copy[key] = view[key];
  copies.set(ns, copy);
  return copy;
}

/** What the new registry's `require()` gives of an ES module (`maybeUnwrapDefault`). */
function newRegistryValue(ns: object, bundle: boolean): unknown {
  const m = ns as Record<string, unknown>;
  if (m.__cjsUnwrapDefault) return m.default;
  if ("module.exports" in m) return m["module.exports"];
  if (!bundle && "default" in m) return m.default;
  return namespaceView(ns);
}

/** What the legacy registry's `require()` gives of an ES module (`requireImpl`). */
function legacyValue(ns: object, returnsDefault: boolean): unknown {
  const m = ns as Record<string, unknown>;
  if (m.__cjsUnwrapDefault === true) return m.default;
  if ("module.exports" in m) return m["module.exports"];
  if (!returnsDefault) return namespaceView(ns);
  if ("default" in m) return m.default;
  return mutableCopy(ns);
}

/**
 * A value as V8's ToDetailString describes it, running none of its code: what `kj::str()` of a
 * handle gives the legacy registry's `require()`.
 */
function detailString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "symbol") return `Symbol(${value.description ?? ""})`;
  if (typeof value === "function") return Function.prototype.toString.call(value);
  if (value !== null && typeof value === "object") return Object.prototype.toString.call(value);
  return String(value);
}

/** A function as one made in C++: no name, length 0 (a `prototype` of its own, as workerd's). */
function nativeLike(body: (...args: unknown[]) => unknown): (...args: unknown[]) => unknown {
  // biome-ignore lint/complexity/useArrowFunction: a function made in C++ has a `prototype`.
  const f = function (...args: unknown[]) {
    return body(...args);
  };
  Object.defineProperty(f, "name", { value: "" });
  return f;
}

/** workerd's `createRequire()` of a Worker with these compiled flags (see above). */
export function workerdCreateRequire(flags: ReadonlySet<string>, host: RequireHost): CreateRequire {
  const newRegistry = usesNewModuleRegistry(flags);
  const nodeNames = flags.has("nodejs_compat_v2");
  const returnsDefault = flags.has("require_returns_default_export");
  // Each module by its id in the registry: its URL (without query and fragment), or its kj::Path.
  const ids = new Map<string, string>();
  for (const name of host.modules)
    ids.set(newRegistry ? urlId(new URL(name, BUNDLE)) : (kjPath([], name) ?? name), name);

  const fromNewRegistry = (referrer: URL) =>
    nativeLike((...args) => {
      // ToString, which throws for a Symbol as V8's does.
      let spec = `${args[0]}`;
      if (nodeNames) spec = nodeSpecifierOf(spec) ?? spec;
      let url: URL;
      try {
        url = new URL(spec, referrer);
      } catch {
        throw new TypeError(`Invalid module specifier: ${spec}`);
      }
      const name = ids.get(urlId(url));
      if (name !== undefined) {
        const found = host.module(name);
        if (found.synthetic) return (found.namespace as { default?: unknown }).default;
        if (found.evaluating)
          throw new Error(`Circular dependency when resolving module: ${url.href}`);
        return newRegistryValue(found.namespace, true);
      }
      if (registersBuiltinModule(url.href, flags))
        return newRegistryValue(host.builtin(url.href), false);
      throw new Error(`Module not found: ${spec}`);
    });

  const fromLegacyRegistry = (referrer: string) =>
    nativeLike((...args) => {
      // kj::Path::parse() of the referrer: a relative path (the URL's path without its `/`).
      const ref = referrer.slice(1);
      const refPath = ref.startsWith("/") ? undefined : kjPath([], ref);
      if (refPath === undefined) throw new Error(`Invalid referrer path: ${ref}`);
      const dir = refPath === "." ? undefined : refPath.split("/").slice(0, -1);
      // kj takes the specifier as a C string: it ends at a NUL.
      let spec = detailString(args[0]).split("\0")[0];
      if (nodeNames) spec = nodeSpecifierOf(spec) ?? spec;
      // From the root (or for a prefixed name), kj::Path::parse(), which takes no absolute path;
      // else the referrer's directory's eval().
      const path =
        dir === undefined || PREFIXED.test(spec)
          ? spec.startsWith("/")
            ? undefined
            : kjPath([], spec)
          : kjPath(dir, spec);
      if (path === undefined) throw new Error(`Invalid specifier path: ${spec}`);
      const name = ids.get(path);
      if (name !== undefined) {
        const found = host.module(name);
        if (found.synthetic) return (found.namespace as { default?: unknown }).default;
        return legacyValue(found.namespace, returnsDefault);
      }
      if (registersBuiltinModule(path, flags))
        return legacyValue(host.builtin(path), returnsDefault);
      throw new Error(`No such module "${path}".`);
    });

  return function createRequire(path: unknown) {
    // What workerd's node:module takes (an absolute path or a `file:` URL), as a URL.
    const text = createRequirePath(path);
    const parsed = new URL(text, "file:///");
    if (newRegistry) return fromNewRegistry(parsed);
    if (parsed.search || parsed.hash)
      throw new Error("The specifier must not have query string parameters or hash fragments.");
    return fromLegacyRegistry(standardPathname(text, parsed));
  };
}

/** Whether this realm's URL parser drops the empty segments a `file:` URL's path starts with. */
const COLLAPSES_FILE_PATHS = new URL("file:////x").pathname !== "//x";

/**
 * The path of `url`, parsed from `text`, as the URL Standard (workerd's ada) has it: Chromium
 * reads `file:////x.js` as `file:///x.js`, a path of `/x.js` where the standard's is `//x.js`.
 */
function standardPathname(text: string, url: URL): string {
  if (!COLLAPSES_FILE_PATHS || url.protocol !== "file:" || url.host !== "") return url.pathname;
  // The standard's preprocessing: no leading or trailing C0 controls and spaces, no tabs or newlines.
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) <= 0x20) start++;
  while (end > start && text.charCodeAt(end - 1) <= 0x20) end--;
  const input = text.slice(start, end).replace(/[\t\n\r]/g, "");
  const slashes = /^file:[\\/]{2}([\\/]*)/i.exec(input)?.[1].length ?? 0;
  return slashes > 1 ? `${"/".repeat(slashes - 1)}${url.pathname}` : url.pathname;
}
