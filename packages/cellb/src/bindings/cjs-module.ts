/**
 * A Worker Loader `{ cjs }` module as an ES module, run as workerd runs CommonJS: not in strict
 * mode unless it says so, `this` is `module.exports`, and importing it gives `module.exports` as
 * the default export.
 *
 * An ES module's own code is always strict, so the CommonJS code runs through `Function`; a realm
 * whose Content Security Policy forbids that (no 'unsafe-eval') runs it as a strict-mode function
 * in the module instead (`strictBody`). Code
 * there is invisible to the bundler (esbuild on Node, the Blob-URL loader in a browser), and its
 * `import()` would resolve against the wrong module. So the code is parsed first (acorn), and each
 * `import("x")` and `require("x")` with a literal specifier is listed in the ES module itself,
 * where the bundler sees it: `import()` calls go to `__cellbImport`, which runs the listed
 * `import("x")`, and `require("x")` gives what workerd's `require()` gives of the listed static
 * import (`requireValueSource`). Other `import()` specifiers fall back to `import()`.
 *
 * `require()` resolves as workerd's (api/commonjs.c++, by the loaded code's own compatibility
 * flags: `RequirePolicy`): a module of the loaded code, a `cloudflare:` module, a Node.js built-in
 * (the realm's own `require`, under nodejs_compat), else workerd's error for its registry.
 */
import { type Node, parse } from "acorn";
import { nodeSpecifierOf } from "../project/import-meta.js";
import { resolveModuleName } from "./module-registry.js";

/** The parameters of the function a CommonJS module's code is the body of. */
const PARAMS = ["module", "exports", "require", "__filename", "__dirname", "__cellbImport"];

/**
 * What workerd's `require()` in a CommonJS module of a Worker does, by the Worker's compiled
 * compatibility flags (`requirePolicyOf`).
 */
export interface RequirePolicy {
  /** `new_module_registry` (not for `python_workers`): jsg/modules-new.c++'s rules. */
  newRegistry: boolean;
  /** `export_commonjs_default`: the legacy registry gives a module's default export. */
  exportDefault: boolean;
  /** `require_returns_default_export`: the legacy registry gives the default, or a copy. */
  returnsDefault: boolean;
  /** Node.js compatibility (`nodejs_compat` or `nodejs_compat_v2`): bare built-in names. */
  nodeCompat: boolean;
  /** `nodejs_als`: `node:async_hooks` without the rest of Node.js compatibility. */
  nodeAls: boolean;
}

/** The `RequirePolicy` of a Worker whose compiled compatibility flags are `flags`. */
export function requirePolicyOf(flags: ReadonlySet<string>): RequirePolicy {
  return {
    newRegistry: flags.has("new_module_registry") && !flags.has("python_workers"),
    exportDefault: flags.has("export_commonjs_default"),
    returnsDefault: flags.has("require_returns_default_export"),
    nodeCompat: flags.has("nodejs_compat") || flags.has("nodejs_compat_v2"),
    nodeAls: flags.has("nodejs_als"),
  };
}

/** What a CommonJS module of loaded code needs to `require()` as workerd does. */
export interface CommonJsRequire {
  policy: RequirePolicy;
  /** The loaded code's ES modules (the others are CommonJS, text, data, JSON or wasm). */
  esModules?: ReadonlySet<string>;
}

/** Without the loaded code's flags: the legacy registry, as dates from 2022-10-31 have it. */
const DEFAULT_REQUIRE: CommonJsRequire = {
  policy: {
    newRegistry: false,
    exportDefault: true,
    returnsDefault: true,
    nodeCompat: false,
    nodeAls: false,
  },
};

/** The `cloudflare:` modules a Worker imports (any other is workerd's "not found"). */
const CLOUDFLARE_MODULES = new Set([
  "cloudflare:email",
  "cloudflare:sockets",
  "cloudflare:workers",
  "cloudflare:workflows",
]);

/** Bare Node.js built-in names, as workerd's Node.js compatibility knows them. */
const NODE_NAMES = (
  "_http_agent _http_client _http_common _http_incoming _http_outgoing _http_server " +
  "_stream_duplex _stream_passthrough _stream_readable _stream_transform _stream_wrap " +
  "_stream_writable _tls_common _tls_wrap assert assert/strict async_hooks buffer " +
  "child_process cluster console constants crypto dgram diagnostics_channel dns dns/promises " +
  "domain events fs fs/promises http http2 https inspector inspector/promises module net os " +
  "path path/posix path/win32 perf_hooks process punycode querystring readline " +
  "readline/promises repl sqlite stream stream/consumers stream/promises stream/web " +
  "string_decoder timers timers/promises tls trace_events tty url util util/types v8 vm " +
  "wasi worker_threads zlib"
).split(" ");

/** Their `node:` specifiers (`node:sys` is `node:util`'s old name: nodeSpecifierOf maps it). */
const NODE_SPECIFIERS = new Set(NODE_NAMES.map((n) => `node:${n}`));

/** What a module required by a listed specifier is: 0 CommonJS or other, 1 ES, 2 built-in. */
type RequiredKind = 0 | 1 | 2;

/**
 * A module namespace as source: `ns` itself when it is one (the module is a module of the realm),
 * else a view of the object a bundler made of the module's exports (esbuild's, on Node) that has
 * a namespace's shape (no prototype, the exports in code-unit order, `Symbol.toStringTag`
 * "Module", not extensible, assignments refused), one per object.
 */
const NAMESPACE_SOURCE = `(ns) => {
  if (Object.prototype.toString.call(ns) === "[object Module]") return ns;
  const views = (globalThis.__cellbNamespaces ??= new WeakMap());
  let view = views.get(ns);
  if (view) return view;
  const target = Object.create(null);
  for (const name of Object.keys(ns).sort())
    Object.defineProperty(target, name, { writable: true, enumerable: true, configurable: false });
  Object.defineProperty(target, Symbol.toStringTag, { value: "Module" });
  Object.preventExtensions(target);
  const own = (t, k) => typeof k === "string" && Object.hasOwn(t, k);
  view = new Proxy(target, {
    get: (t, k) => (own(t, k) ? ns[k] : t[k]),
    getOwnPropertyDescriptor: (t, k) =>
      own(t, k)
        ? { value: ns[k], writable: true, enumerable: true, configurable: false }
        : Reflect.getOwnPropertyDescriptor(t, k),
    set: () => false,
    defineProperty: () => false,
    deleteProperty: (t, k) => !Reflect.has(t, k),
    setPrototypeOf: (t, p) => p === null,
  });
  views.set(ns, view);
  return view;
}`;

/**
 * The value workerd's `require()` gives of a resolved module's namespace `ns`, as source: a
 * function of `(ns, kind)` (`RequiredKind`).
 *
 * New registry (modules-new.c++'s `maybeUnwrapDefault`, the two flags not read): an ES module's
 * default when its `__cjsUnwrapDefault` export is truthy, else its `module.exports` export when it
 * has one, else a module of the code gives its namespace and a built-in its default (namespace
 * without one); CommonJS, text, JSON, data and wasm modules give their default.
 *
 * Legacy registry (modules.c++'s `requireImpl`): an ES module's default when `__cjsUnwrapDefault`
 * is `true`, else its `module.exports` export when it has one; then the default under
 * export_commonjs_default; else the namespace without require_returns_default_export; else the
 * default, or (no default) a copy of the namespace with no prototype, one per module.
 */
function requireValueSource({ newRegistry, exportDefault, returnsDefault }: RequirePolicy): string {
  const namespace = `const namespace = ${NAMESPACE_SOURCE};`;
  if (newRegistry)
    return [
      "(() => {",
      namespace,
      "return (ns, kind) =>",
      '  kind === 0 || ns.__cjsUnwrapDefault ? ns.default : "module.exports" in ns ? ns["module.exports"]',
      '  : kind === 2 && "default" in ns ? ns.default : namespace(ns);',
      "})()",
    ].join("\n");
  const rest = exportDefault
    ? ["  return ns.default;"]
    : !returnsDefault
      ? ["  return namespace(ns);"]
      : [
          '  if ("default" in ns) return ns.default;',
          "  const copies = (globalThis.__cellbRequireCopies ??= new WeakMap());",
          "  let copy = copies.get(ns);",
          "  if (!copy) {",
          "    const view = namespace(ns);",
          "    copy = Object.create(null);",
          "    for (const key of Reflect.ownKeys(view)) copy[key] = view[key];",
          "    copies.set(ns, copy);",
          "  }",
          "  return copy;",
        ];
  return [
    "(() => {",
    ...(exportDefault ? [] : [namespace]),
    "return (ns, kind) => {",
    "  if (kind !== 0) {",
    "    if (ns.__cjsUnwrapDefault === true) return ns.default;",
    '    if ("module.exports" in ns) return ns["module.exports"];',
    "  }",
    ...rest,
    "};",
    "})()",
  ].join("\n");
}

/**
 * kj::Path's `eval` of `spec` from the directory `base` (its parts): the path's parts joined by
 * `/` (`.` for none), or `undefined` where kj refuses (`..` out of the root, a NUL). As source
 * too (`KJ_PATH_SOURCE`), for specifiers only known when the code runs.
 */
export function kjPath(base: readonly string[], spec: string): string | undefined {
  const parts = spec.startsWith("/") ? [] : [...base];
  for (const part of spec.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return undefined;
      parts.pop();
    } else if (part.includes("\0")) return undefined;
    else parts.push(part);
  }
  return parts.join("/") || ".";
}

const KJ_PATH_SOURCE = `(base, spec) => {
  const parts = spec.startsWith("/") ? [] : [...base];
  for (const part of spec.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return undefined;
      parts.pop();
    } else if (part.includes("\\0")) return undefined;
    else parts.push(part);
  }
  return parts.join("/") || ".";
}`;

/** Where workerd's `require(spec)` in module `name` leads (`resolveRequire`). */
type Resolution =
  | { module: string }
  | { builtin: string; cloudflare?: boolean }
  | { error: string; type?: boolean };

const PREFIXED = /^(node|cloudflare|workerd):/;

/** Whether `spec` is a Node.js built-in this policy gives. */
const nodeBuiltin = (spec: string, policy: RequirePolicy) =>
  (policy.nodeCompat && NODE_SPECIFIERS.has(spec)) ||
  (policy.nodeAls && spec === "node:async_hooks");

/**
 * Where workerd's `require(spec)` in module `name` of loaded code whose modules are `names` leads
 * (api/commonjs.c++): a bare Node.js built-in name is its `node:` one under Node.js compatibility;
 * then, with the new registry, the specifier is a URL relative to `file:///bundle/<name>`, and
 * nothing found is `Module not found: <spec>`; with the legacy one, `node:`, `cloudflare:` and
 * `workerd:` specifiers are paths of their own, any other is a path relative to the module's
 * directory (TypeError `Invalid module specifier` where kj::Path refuses it), and nothing found
 * is `No such module "<path>".`.
 */
export function resolveRequire(
  spec: string,
  name: string,
  names: ReadonlySet<string>,
  policy: RequirePolicy,
): Resolution {
  if (policy.nodeCompat) spec = nodeSpecifierOf(spec) ?? spec;
  const builtin = (path: string): Resolution | undefined =>
    nodeBuiltin(path, policy)
      ? { builtin: path }
      : CLOUDFLARE_MODULES.has(path)
        ? { builtin: path, cloudflare: true }
        : undefined;
  if (policy.newRegistry) {
    const notFound = { error: `Module not found: ${spec}` };
    if (PREFIXED.test(spec)) return builtin(spec) ?? notFound;
    let href: string;
    try {
      href = new URL(spec, new URL(name, "file:///bundle/")).href;
    } catch {
      return notFound;
    }
    for (const n of names) if (new URL(n, "file:///bundle/").href === href) return { module: n };
    return notFound;
  }
  const invalid = { error: `Invalid module specifier "${spec}".`, type: true };
  if (PREFIXED.test(spec)) {
    const path = kjPath([], spec);
    if (path === undefined) return invalid;
    return builtin(spec === "node:process" ? spec : path) ?? { error: `No such module "${path}".` };
  }
  const path = kjPath(name.split("/").slice(0, -1), spec);
  if (path === undefined) return invalid;
  if (names.has(path)) return { module: path };
  return { error: `No such module "${path}".` };
}

/**
 * `resolveRequire` as source, for a specifier only known when the code runs: `(spec)` gives
 * `{ name }` (a module of the code), `{ builtin }` or `{ error, type }`.
 */
function resolveRequireSource(name: string, policy: RequirePolicy): string {
  const q = JSON.stringify;
  const nodeNames = policy.nodeCompat ? q([...NODE_SPECIFIERS]) : "[]";
  return `((policy, cloudflare, nodeNames) => {
  const kjPath = ${KJ_PATH_SOURCE};
  const node = new Set(nodeNames);
  const map = (spec) => {
    if (!policy.nodeCompat) return spec;
    if (spec === "sys" || spec === "node:sys") return "node:util";
    return node.has("node:" + spec) ? "node:" + spec : spec;
  };
  const builtin = (path) =>
    (path.startsWith("node:") && node.has(path)) || (policy.nodeAls && path === "node:async_hooks")
      ? { builtin: path }
      : cloudflare.includes(path) ? { builtin: path, cloudflare: true } : undefined;
  return (spec) => {
    spec = map(spec);
    if (policy.newRegistry) {
      const notFound = { error: "Module not found: " + spec };
      if (/^(node|cloudflare|workerd):/.test(spec)) return builtin(spec) ?? notFound;
      let url;
      try {
        url = new URL(spec, new URL(${q(name)}, "file:///bundle/"));
      } catch {
        return notFound;
      }
      return url.href.startsWith("file:///bundle/")
        ? { name: decodeURIComponent(url.pathname.slice("/bundle/".length)), error: notFound.error }
        : notFound;
    }
    const invalid = { error: 'Invalid module specifier "' + spec + '".', type: true };
    if (/^(node|cloudflare|workerd):/.test(spec)) {
      const path = kjPath([], spec);
      if (path === undefined) return invalid;
      return builtin(spec === "node:process" ? spec : path) ?? { error: 'No such module "' + path + '".' };
    }
    const path = kjPath(${q(name.split("/").slice(0, -1))}, spec);
    if (path === undefined) return invalid;
    return { name: path, error: 'No such module "' + path + '".' };
  };
})(${q(policy)}, ${q([...CLOUDFLARE_MODULES])}, ${nodeNames})`;
}

let compiles: boolean | undefined;

/**
 * Whether this realm may build a function from source text: a Content Security Policy whose
 * `script-src` has no 'unsafe-eval' forbids `new Function` (asked once per realm).
 */
export function realmCompilesFunctions(): boolean {
  if (compiles === undefined) {
    try {
      new Function("");
      compiles = true;
    } catch {
      compiles = false;
    }
  }
  return compiles;
}

/**
 * The code of a CommonJS module, for a realm that cannot build functions from source: the body of
 * a function in the ES module itself, so strict mode, which nearly every CommonJS module runs in
 * unchanged (`this` is still `module.exports`). A body strict mode cannot parse (`with`, an octal
 * literal, `await` as a name) gives a module that throws, saying why.
 */
function strictBody(body: string, name: string): string[] {
  const fn = `function __cellbCommonJsBody(${PARAMS.join(", ")}) {\n${body}\n}`;
  try {
    parse(fn, { ecmaVersion: "latest", sourceType: "module" });
  } catch {
    return [
      `throw new EvalError(${JSON.stringify(`${name}: a CommonJS module that strict mode cannot parse needs 'unsafe-eval' in the Content Security Policy, to run as a sloppy-mode function as on workerd`)});`,
    ];
  }
  return [
    fn,
    `__cellbCommonJsBody.call(module.exports, module, module.exports, __cellbRequire, ${JSON.stringify(name)}, "/", __cellbImport);`,
  ];
}

interface Scan {
  /** Literal specifiers of `import()` calls, and where each call's `import` keyword starts. */
  imports: { spec?: string; at: number }[];
  /** Literal specifiers of `require()` calls. */
  requires: Set<string>;
  /** Whether `require` is used otherwise (a computed specifier, passed as a value). */
  computedRequire: boolean;
}

function scan(source: string): Scan | undefined {
  let ast: Node;
  try {
    ast = parse(source, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: true,
      allowHashBang: true,
    });
  } catch {
    return undefined; // `Function` reports the syntax error when the module is evaluated
  }
  const found: Scan = { imports: [], requires: new Set(), computedRequire: false };
  const literal = (n: any) =>
    n?.type === "Literal" && typeof n.value === "string" ? (n.value as string) : undefined;
  const visit = (n: any) => {
    if (!n || typeof n.type !== "string") return;
    if (n.type === "ImportExpression") found.imports.push({ spec: literal(n.source), at: n.start });
    if (
      n.type === "CallExpression" &&
      n.callee?.type === "Identifier" &&
      n.callee.name === "require" &&
      n.arguments.length === 1
    ) {
      const spec = literal(n.arguments[0]);
      if (spec !== undefined) {
        found.requires.add(spec);
        return;
      }
    }
    if (n.type === "Identifier" && n.name === "require") found.computedRequire = true;
    for (const key of Object.keys(n)) {
      // A property's name is no reference to `require` (`x.require`, `{ require: … }`).
      if (key === "property" && n.type === "MemberExpression" && !n.computed) continue;
      if (key === "key" && n.type === "Property" && !n.computed) continue;
      const v = n[key];
      if (Array.isArray(v)) for (const c of v) visit(c);
      else if (v && typeof v === "object" && typeof v.type === "string") visit(v);
    }
  };
  visit(ast);
  return found;
}

/** The relative specifier of module `to` from module `from` (both module names). */
function relativeSpecifier(from: string, to: string): string {
  const base = from.split("/").slice(0, -1);
  const target = to.split("/");
  let common = 0;
  while (common < base.length && common < target.length - 1 && base[common] === target[common])
    common++;
  const up = base.length - common;
  return (up ? "../".repeat(up) : "./") + target.slice(common).join("/");
}

/**
 * `names`: the loaded Worker's modules. A literal `require()` specifier that names one of them (as
 * workerd resolves it: `resolveRequire`) is listed as a static import the bundler links, as is a
 * `cloudflare:` module; a Node.js built-in is the realm's own `require()`'s; anything else throws
 * workerd's error when it is called, so `try { require("optional") } catch {}` works as in
 * CommonJS. Without `names`, every relative specifier is listed. `require` gives the loaded code's
 * compatibility flags and ES modules (default: the legacy registry, as dates from 2022-10-31).
 * Any other `import()` goes through the realm's resolution (the loaders' module registry).
 */
export function commonJsModule(
  source: string,
  name: string,
  names?: ReadonlySet<string>,
  options: { compileFunctions?: boolean; require?: CommonJsRequire } = {},
): string {
  const found = scan(source) ?? {
    imports: [],
    requires: new Set<string>(),
    computedRequire: false,
  };
  const { policy, esModules } = options.require ?? DEFAULT_REQUIRE;
  const listed = (spec: string | undefined): spec is string =>
    spec !== undefined &&
    /^\.{1,2}\//.test(spec) &&
    (!names || resolveModuleName(spec, name, names) !== undefined);
  // Each `import(…)` keyword becomes `__cellbImport` (same length: positions stay valid).
  let body = source;
  for (const { at } of [...found.imports].sort((a, b) => b.at - a.at))
    body = `${body.slice(0, at)}__cellbImport${body.slice(at + "import".length)}`;
  const q = JSON.stringify;
  // Each literal require(): a module of the code, a built-in, or workerd's error.
  const deps: string[] = [];
  const required: string[] = [];
  const byName = new Map<string, number>();
  const depOf = (specifier: string, kind: RequiredKind, module?: string) => {
    const key = module ?? specifier;
    let i = byName.get(key);
    if (i === undefined) {
      i = deps.length;
      byName.set(key, i);
      deps.push(`import * as __cellbDep${i} from ${q(specifier)};`);
      if (module !== undefined) required.push(`${q(module)}: [__cellbDep${i}, ${kind}]`);
    }
    return `[__cellbDep${i}, ${kind}]`;
  };
  const entries: string[] = [];
  for (const spec of found.requires) {
    const to: Resolution = names
      ? resolveRequire(spec, name, names, policy)
      : /^\.{1,2}\//.test(spec)
        ? { module: new URL(spec, `file:///${name}`).pathname.slice(1) }
        : resolveRequire(spec, name, new Set(), policy);
    let entry: string;
    if ("module" in to) {
      const kind: RequiredKind = !esModules || esModules.has(to.module) ? 1 : 0;
      entry = depOf(names ? relativeSpecifier(name, to.module) : spec, kind, to.module);
    } else if ("builtin" in to)
      entry = to.cloudflare ? depOf(to.builtin, 2) : `{ builtin: ${q(to.builtin)} }`;
    else entry = `{ error: ${q(to.error)}${to.type ? ", type: true" : ""} }`;
    entries.push(`${q(spec)}: ${entry}`);
  }
  const imports = [...new Set(found.imports.map((i) => i.spec).filter(listed))];
  const lines = [
    ...deps,
    `const __cellbRequired = { ${entries.join(", ")} };`,
    `const __cellbRequiredModules = { ${required.join(", ")} };`,
    `const __cellbImported = { ${imports.map((spec) => `${q(spec)}: () => import(${q(spec)})`).join(", ")} };`,
    "const __cellbImport = (spec) => (__cellbImported[spec] ?? (() => import(spec)))();",
    `const __cellbRequireValue = ${requireValueSource(policy)};`,
    ...(found.computedRequire
      ? [`const __cellbResolveRequire = ${resolveRequireSource(name, policy)};`]
      : []),
    "const __cellbRequire = (spec) => {",
    // ToString, which throws for a Symbol as workerd's conversion does.
    "  spec = `${spec}`;",
    `  let to = Object.hasOwn(__cellbRequired, spec) ? __cellbRequired[spec] : ${
      found.computedRequire ? "__cellbResolveRequire(spec)" : "undefined"
    };`,
    "  if (to === undefined) throw new Error(`Cannot find module '${spec}'`);",
    // A module of the code that no literal specifier listed: none to give.
    "  if (to.name !== undefined) {",
    "    if (!Object.hasOwn(__cellbRequiredModules, to.name)) throw new Error(to.error);",
    "    to = __cellbRequiredModules[to.name];",
    "  }",
    "  if (Array.isArray(to)) return __cellbRequireValue(to[0], to[1]);",
    '  if (to.builtin !== undefined && typeof require === "function") return require(to.builtin);',
    "  if (to.builtin !== undefined) throw new Error(`Cannot find module '${spec}'`);",
    "  throw new (to.type ? TypeError : Error)(to.error);",
    "};",
    "const module = { exports: {} };",
    ...((options.compileFunctions ?? realmCompilesFunctions())
      ? [
          `new Function(${PARAMS.map((p) => q(p)).join(", ")}, ${q(`${body}\n//# sourceURL=${name.replace(/\s/g, "%20")}`)})`,
          `  .call(module.exports, module, module.exports, __cellbRequire, ${q(name)}, "/", __cellbImport);`,
        ]
      : strictBody(body, name)),
    "export default module.exports;",
  ];
  return lines.join("\n");
}
