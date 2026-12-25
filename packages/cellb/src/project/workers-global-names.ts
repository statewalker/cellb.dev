/**
 * The Workers globals substituted into browser bundles (`scheduler` aside, which is an
 * expression): each is read from the realm that runs the code. workers-globals.ts spells the
 * same list as static re-exports, because esbuild `inject` needs a literal module.
 */
export const WORKERS_GLOBAL_NAMES = [
  "Headers",
  "Request",
  "Response",
  "WebSocketPair",
  "caches",
  // workerd's own classes of `caches` (a browser's are another API's).
  "Cache",
  "CacheStorage",
  "HTMLRewriter",
  "WebSocketRequestResponsePair",
  "WebSocket",
  "CloseEvent",
  // The internet service's fetch (core/network.ts): by default public addresses only.
  "fetch",
  // workerd's event targets and global scope, whose listeners' exceptions are the Worker's
  // (core/dispatch-exceptions.ts, spec_compliant_dispatch_exceptions), and whose signals abort
  // with workerd's reasons (ws/workers-abort.ts).
  "EventTarget",
  "AbortController",
  "AbortSignal",
  "ErrorEvent",
  "addEventListener",
  "removeEventListener",
  "dispatchEvent",
  "reportError",
  // Its callback's exception is reported at the Worker's global, as workerd's (#594).
  "queueMicrotask",
  // workerd's `Cloudflare`, whose `compatibilityFlags` are the Worker's own
  // (core/workerd-extensions.ts).
  "Cloudflare",
  // Errors cloned in the project's enhanced_error_serialization mode (core/error-serialization.ts).
  "structuredClone",
  // One made with `new` has a stack, as workerd's (a browser's captures none).
  "DOMException",
  // The host's, else a polyfill (Node.js 22 has none), as workerd has one at every date.
  "URLPattern",
] as const;

/**
 * workerd's Performance classes (api/performance.h): globals of Worker code only under
 * `enable_global_performance_classes` or `enable_nodejs_perf_hooks_module` (both implied by
 * nodejs_compat from 2026-03-17), worker-globals-flags.ts.
 */
export const PERFORMANCE_CLASS_NAMES = [
  "Performance",
  "PerformanceEntry",
  "PerformanceMark",
  "PerformanceMeasure",
  "PerformanceResourceTiming",
  "PerformanceObserver",
  "PerformanceObserverEntryList",
] as const;

/**
 * A module source exporting `name`, an object standing for the global object's properties
 * `names`, as esbuild `define`s of `globalThis.<n>` and `self.<n>` read, assign and delete them:
 * each reads the module's binding of its name when read (a module evaluated before the one that
 * defines the binding finds it there once defined) until it is assigned, as a global object's
 * property is, and then holds its own value; `delete` takes it away.
 */
export function globalObjectSource(name: string, names: readonly string[]): string {
  const props = names.map(
    (n) =>
      `get ${n}() { return ${n}; }, set ${n}(v) { Object.defineProperty(this, "${n}", { value: v, writable: true, enumerable: true, configurable: true }); }`,
  );
  return `export const ${name} = { ${props.join(", ")} };`;
}

/**
 * esbuild `define`s reading, assigning and deleting each of `names` through the global object
 * (`globalThis.<n>`, `self.<n>`) as a property of the bundle's object `name`
 * (globalObjectSource's), not as the bare name: code that binds the name itself reads the global
 * through the global object (`const process = globalThis.process`), which a bare name would make
 * its own binding.
 */
export function globalObjectDefines(
  name: string,
  names: readonly string[],
): Record<string, string> {
  const defines: Record<string, string> = {};
  for (const n of names) {
    defines[`globalThis.${n}`] = `${name}.${n}`;
    defines[`self.${n}`] = `${name}.${n}`;
  }
  return defines;
}

/**
 * The Workers globals Worker code may also assign, as workerd's global object holds them in
 * writable properties (a DOM shim sets `globalThis.navigator`), and those a project's flags may
 * leave out: each is read and written through one object of the bundle's,
 * `__cellbWritableGlobals`, which its injected globals module exports (`navigator` and
 * `Navigator`: workerd's, or undefined without `global_navigator`, workers-navigator.ts;
 * `importScripts`: workerd's unimplemented one without `no_global_importscripts`, else
 * undefined, workers-import-scripts.ts; `MessageChannel` (core/dispatch-exceptions.ts's) and
 * `MessagePort` without `expose_global_message_channel`, the Performance classes without
 * `enable_global_performance_classes`, `Temporal` without `temporal` (the realm's, where it has
 * one, with it), and `EventCounts`, which workerd never has, undefined: worker-globals-flags.ts's
 * `hiddenGlobalsOf`).
 */
export const WRITABLE_GLOBAL_NAMES = [
  "navigator",
  "Navigator",
  "importScripts",
  "MessageChannel",
  "MessagePort",
  ...PERFORMANCE_CLASS_NAMES,
  "Temporal",
  "EventCounts",
] as const;

/**
 * Each writable global as a JS expression over the realm that runs the code, whose host gives its
 * Workers globals in `globalThis.__cellsGlobals` (browser-host.ts, node-load.ts): the host's
 * (undefined included), else the realm's. The realm is read through a parameter: in a bundle built
 * with `writableGlobalDefines`, `globalThis.navigator` would be the bundle's object itself.
 */
export const WRITABLE_GLOBAL_EXPRESSIONS: Record<(typeof WRITABLE_GLOBAL_NAMES)[number], string> =
  Object.fromEntries(
    WRITABLE_GLOBAL_NAMES.map((n) => [
      n,
      `((realm) => ("${n}" in (realm.__cellsGlobals ?? {}) ? realm.__cellsGlobals.${n} : realm.${n}))(globalThis)`,
    ]),
  ) as Record<(typeof WRITABLE_GLOBAL_NAMES)[number], string>;

/** The writable globals of such a bundle: the bundle's own object, `__cellbWritableGlobals`. */
export const WRITABLE_GLOBALS_SOURCE = `export const __cellbWritableGlobals = { ${WRITABLE_GLOBAL_NAMES.map((n) => `${n}: ${WRITABLE_GLOBAL_EXPRESSIONS[n]}`).join(", ")} };`;

/**
 * esbuild `define`s reading and writing each writable Workers global, as a bare name and through
 * the global object (`globalThis.X`, `self.X`), as a property of the bundle's
 * `__cellbWritableGlobals`. `"X" in globalThis` is not rewritten.
 */
export function writableGlobalDefines(): Record<string, string> {
  const defines: Record<string, string> = {};
  for (const name of WRITABLE_GLOBAL_NAMES)
    for (const ref of [name, `globalThis.${name}`, `self.${name}`])
      defines[ref] = `__cellbWritableGlobals.${name}`;
  return defines;
}

/** The timer globals the injected globals module gives (scheduler.ts's TIMER_GLOBALS). */
export const TIMER_GLOBAL_NAMES = [
  "setTimeout",
  "setInterval",
  "clearTimeout",
  "clearInterval",
  "scheduler",
] as const;

/** The module injected beside `workersGlobalDefines`: globalAliasesSource. */
export const WORKERS_GLOBAL_ALIASES = "cellb:global-aliases";

const aliasOf = (name: string) => `__cellbGlobal_${name}`;

/**
 * The source of a module giving each substituted Workers global a name of CellB's own, which
 * `workersGlobalDefines` puts for `globalThis.X`: under the bare name, a module that declares it
 * (a Git client's `fetch()` that calls `globalThis.fetch()`) would read its own. `globals` is the
 * module that exports them; `fetchFrom` the one that exports `fetch`, where it is another.
 */
export function globalAliasesSource(globals: string, fetchFrom = globals): string {
  return WORKERS_GLOBAL_NAMES.map(
    (n) =>
      `export { ${n} as ${aliasOf(n)} } from ${JSON.stringify(n === "fetch" ? fetchFrom : globals)};`,
  ).join("\n");
}

/**
 * esbuild `define`s reading each Workers global through the global object (`globalThis.X`,
 * `self.X`) as the substituted global, by its alias, so `inject` supplies it there too: on workerd
 * they are properties of the global object (statewalker/cellb.dev#458). `"X" in globalThis` and an
 * assignment to `globalThis.X` are not rewritten. The writable ones are `writableGlobalDefines`'.
 */
export function workersGlobalDefines(): Record<string, string> {
  const defines: Record<string, string> = writableGlobalDefines();
  for (const name of WORKERS_GLOBAL_NAMES) {
    defines[`globalThis.${name}`] = aliasOf(name);
    defines[`self.${name}`] = aliasOf(name);
  }
  Object.assign(defines, ownGlobalDefines(OWN_GLOBAL_NAMES));
  // The injected globals module's own (statewalker/cellb.dev#339). `Promise` itself stays the
  // realm's: its identity is observable (`p.constructor === Promise`).
  defines["Promise.withResolvers"] = "__cellbPromiseWithResolvers";
  return defines;
}

/**
 * The injected globals module's own globals: `self`, the Worker's global scope
 * (statewalker/cellb.dev#581), and the timers and `scheduler` (statewalker/cellb.dev#582).
 */
export const OWN_GLOBAL_NAMES = ["self", ...TIMER_GLOBAL_NAMES] as const;

/**
 * esbuild `define`s reading and writing each of `names`, as a bare name and through the global
 * object (`globalThis.X`, `self.X`), as a property of the object the injected globals module
 * exports, `__cellbOwnGlobals` (`ownGlobalsSource`). So an assignment through any of them
 * (`globalThis.setTimeout = f`, as fake timers do) is what the others read, as on workerd, whose
 * global object holds them as writable properties, and never the realm's. A name code declares
 * itself (`var setTimeout = (...a) => globalThis.setTimeout(...a)`, `const self = globalThis.self`)
 * stays its own, while `globalThis.X` still reads the global one, never that declaration.
 */
export function ownGlobalDefines(names: readonly string[]): Record<string, string> {
  const defines: Record<string, string> = {};
  for (const name of names)
    for (const ref of [name, `globalThis.${name}`, `self.${name}`])
      defines[ref] = `__cellbOwnGlobals.${name}`;
  return defines;
}

/** The module source of `__cellbOwnGlobals`, over the module's own exports `names`. */
export const ownGlobalsSource = (names: readonly string[]): string =>
  `export const __cellbOwnGlobals = { ${names.join(", ")} };`;

/**
 * nodejs_compat's global `process` (statewalker/cellb.dev#583): the bundle's own, read and
 * written through the injected holder `__cellbProcessGlobal` whether named as `process`,
 * `globalThis.process` or `self.process`, so an assignment replaces it for all three, as on
 * workerd (a writable data property of the global object), and never the host realm's.
 */
export const PROCESS_GLOBAL_DEFINES: Record<string, string> = {
  process: "__cellbProcessGlobal.process",
  "globalThis.process": "__cellbProcessGlobal.process",
  "self.process": "__cellbProcessGlobal.process",
};

/**
 * The injected globals module's `self` (the Worker's global scope, statewalker/cellb.dev#581):
 * the realm itself, which a browser worker's own `self` is, and Node's realm lacks.
 */
export const SELF_GLOBAL_SOURCE = "export const self = globalThis;";
