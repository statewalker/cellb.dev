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
  "MessageChannel",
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
] as const;

/**
 * The timer globals every bundle's injected globals module gives (scheduler.ts's TIMER_GLOBALS in
 * browsers, workers-globals.ts on Node), which Worker code also reads through the global object:
 * a callback's exception is then the Worker's (logged), not the realm's, which ends a Node host
 * (statewalker/cellb.dev#594), and `globalThis.setTimeout === setTimeout`, as on workerd. They are
 * read as properties of the bundle's `__cellbGlobalTimers`, not as the bare name: code that binds
 * one of these names reads the global through the global object
 * (`export const setTimeout = globalThis.setTimeout?.bind(globalThis)`, unenv's node:timers).
 */
export const TIMER_GLOBAL_NAMES = [
  "setTimeout",
  "setInterval",
  "clearTimeout",
  "clearInterval",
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

/** The module source exporting `__cellbGlobalTimers`, over the module's own timer bindings. */
export const GLOBAL_TIMERS_SOURCE = globalObjectSource("__cellbGlobalTimers", TIMER_GLOBAL_NAMES);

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
 * writable properties (a DOM shim sets `globalThis.navigator`): each is read and written through
 * one object of the bundle's, `__cellbWritableGlobals`, which its injected globals module exports
 * (`navigator` and `Navigator`: workerd's, or undefined without `global_navigator`,
 * workers-navigator.ts; `importScripts`: workerd's unimplemented one without
 * `no_global_importscripts`, else undefined, workers-import-scripts.ts).
 */
export const WRITABLE_GLOBAL_NAMES = ["navigator", "Navigator", "importScripts"] as const;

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

/**
 * esbuild `define`s reading each Workers global through the global object (`globalThis.X`,
 * `self.X`) as the substituted global, so `inject` supplies it there too: on workerd they are
 * properties of the global object (statewalker/cellb.dev#458). `"X" in globalThis` and an
 * assignment to `globalThis.X` are not rewritten. The writable ones are `writableGlobalDefines`'.
 */
export function workersGlobalDefines(): Record<string, string> {
  const defines: Record<string, string> = writableGlobalDefines();
  for (const name of WORKERS_GLOBAL_NAMES) {
    defines[`globalThis.${name}`] = name;
    defines[`self.${name}`] = name;
  }
  Object.assign(defines, globalObjectDefines("__cellbGlobalTimers", TIMER_GLOBAL_NAMES));
  // The injected globals module's own (statewalker/cellb.dev#339). `Promise` itself stays the
  // realm's: its identity is observable (`p.constructor === Promise`).
  defines["Promise.withResolvers"] = "__cellbPromiseWithResolvers";
  return defines;
}
