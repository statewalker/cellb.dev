import {
  classHandle,
  cross,
  ctxExports,
  type DurableObjectClass,
  entrypointStub,
  ISOLATED,
  type IsolatedClass,
  loadedEventScope,
  ON_ABORT,
  pipeTo,
  REFUSE,
  rpcPromise,
} from "../core/handles.js";
import { isMemoryLimit } from "../core/memory-limit.js";
import {
  type CompatConfig,
  enhancedErrorSerialization,
  requestPolicyOf,
} from "../project/compat-flags.js";
import { compileCompatibilityFlags } from "../project/compatibility-flags.js";
import { fetcherUnder, type RedirectPolicy, requestClassOf } from "../ws/workers-fetch.js";
import { type CommonJsRequire, commonJsModule, requirePolicyOf } from "./cjs-module.js";

/** workerd's refusal of a loaded Worker's entrypoint passed on to another Worker. */
const DYNAMIC_ENTRYPOINT =
  "Entrypoints to dynamically-loaded workers cannot be transferred to other Workers, because the system does not know how to reload this Worker from scratch. Instead, have the parent Worker expose an entrypoint which constructs the dynamic worker and forwards to it.";

/** What `env.LOADER.get(id, () => code)` returns from its callback (workerd's WorkerCode). */
export interface WorkerCode {
  compatibilityDate?: string;
  compatibilityFlags?: string[];
  mainModule: string;
  modules: Record<
    string,
    | string
    | WebAssembly.Module
    | {
        js?: string;
        esModule?: string;
        cjs?: string;
        text?: string;
        json?: unknown;
        /** The bytes, or (from `compileWasmModules`) the compiled module. */
        wasm?: BufferSource | WebAssembly.Module;
      }
    | { data: BufferSource }
  >;
  env?: Record<string, unknown>;
  globalOutbound?: unknown;
  /** Tail Workers: stubs whose `tail(events)` receives each invocation's logs and exceptions. */
  tails?: { tail(events: TailEvent[]): unknown }[];
}

export interface TailLog {
  message: unknown[];
  level: string;
  timestamp: number;
}

export interface TailEvent {
  scriptName: string;
  outcome: "ok" | "exception";
  eventTimestamp: number;
  /** What the trace is for, as on workerd: a fetch's request, or an RPC call's method. */
  event: { request: { url: string; method: string } } | { rpcMethod: string } | null;
  logs: TailLog[];
  exceptions: { name: string; message: string; timestamp: number }[];
  diagnosticsChannelEvents: unknown[];
}

/** The kinds a `WorkerCode.modules` object names, one per module (CellB adds `esModule`). */
const MODULE_KINDS = ["js", "cjs", "text", "data", "json", "py", "wasm", "esModule"];

/**
 * Refuses `code` where workerd's Worker Loader refuses it (api/worker-loader.c++'s
 * `extractSource`): no modules, a string module whose name is not `.js` (or `.py`), an object
 * naming no kind or more than one, `data` that is no buffer.
 */
export function checkWorkerCode(code: WorkerCode): void {
  const entries = Object.entries(code.modules ?? {});
  if (!entries.length) throw new TypeError("Dynamic Worker code must contain at least one module.");
  const NAME =
    "Module name must end with '.js' or '.py' (or the content must be an object indicating the type explicitly). Got: ";
  for (const [name, m] of entries) {
    if (typeof m === "string") {
      if (name.endsWith(".js") || name.endsWith(".py")) continue;
      if (name.endsWith(".ts") || name.endsWith(".tsx") || name.endsWith(".jsx"))
        throw new TypeError(
          `${NAME}${name}. If you're trying to load TypeScript, bundle it first with '@cloudflare/worker-bundler' and pass the generated JavaScript modules.`,
        );
      throw new TypeError(`${NAME}${name}`);
    }
    if (m instanceof WebAssembly.Module) continue;
    const kinds = MODULE_KINDS.filter((k) => (m as Record<string, unknown>)[k] !== undefined);
    if (kinds.length !== 1)
      throw new TypeError(
        `Each module must contain exactly one of 'js', 'cjs', 'text', 'data', 'json', 'py', or 'wasm'. Module '${name}' contained ${kinds.length} properties.`,
      );
    const data = (m as { data?: unknown }).data;
    if (kinds[0] === "data" && !(data instanceof ArrayBuffer || ArrayBuffer.isView(data)))
      throw new TypeError(
        "Incorrect type for the 'data' field on 'Module': the provided value is not of type 'ArrayBuffer or ArrayBufferView'.",
      );
  }
}

/** `bytes` as base64 text. */
function base64(bytes: BufferSource): string {
  const view = ArrayBuffer.isView(bytes)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  let bin = "";
  for (const b of view) bin += String.fromCharCode(b);
  return btoa(bin);
}

/**
 * One `WorkerCode.modules` entry as ES module source; text and JSON become a default export,
 * data bytes an `ArrayBuffer`, wasm bytes a compiled `WebAssembly.Module`, and a CommonJS
 * module's `module.exports` the default export. `name` names a CommonJS module in stack traces;
 * `names` and `require` (commonJsRequireOf) are the code's modules and what its `require()` does.
 */
export function moduleText(
  entry: WorkerCode["modules"][string],
  name = "module.cjs",
  names?: ReadonlySet<string>,
  require?: CommonJsRequire,
): string {
  if (typeof entry === "string") return entry;
  const m = (entry instanceof WebAssembly.Module ? { wasm: entry } : entry) as {
    js?: string;
    esModule?: string;
    cjs?: string;
    text?: string;
    json?: unknown;
    data?: BufferSource;
    wasm?: BufferSource | WebAssembly.Module;
  };
  if (typeof m.cjs === "string") return commonJsModule(m.cjs, name, names, { require });
  if (m.wasm instanceof WebAssembly.Module)
    return `export default globalThis.${WASM_TABLE}[${JSON.stringify(wasmModuleKey(m.wasm))}];`;
  if (m.wasm)
    return `export default new WebAssembly.Module(Uint8Array.from(atob("${base64(m.wasm)}"), (c) => c.charCodeAt(0)));`;
  // workerd copies the bytes when the code is loaded: each load has its own ArrayBuffer.
  if (m.data)
    return `export default Uint8Array.from(atob("${base64(m.data)}"), (c) => c.charCodeAt(0)).buffer;`;
  return m.js ?? m.esModule ?? `export default ${JSON.stringify(m.text ?? m.json)};`;
}

/** The realm's table of compiled wasm modules of loaded code, by key. */
export const WASM_TABLE = "__cellsWasmModules";
const keys = new WeakMap<WebAssembly.Module, string>();
let lastKey = 0;

/** The key of `mod` in this realm's wasm table (registered on first use). */
export function wasmModuleKey(mod: WebAssembly.Module): string {
  let key = keys.get(mod);
  if (!key) {
    key = `w${++lastKey}`;
    keys.set(mod, key);
    registerWasmModules({ [key]: mod });
  }
  return key;
}

/** Puts compiled modules in this realm's wasm table (an isolate receives its loader's). */
export function registerWasmModules(modules: Record<string, WebAssembly.Module>): void {
  const g = globalThis as Record<string, unknown>;
  g[WASM_TABLE] ??= {};
  Object.assign(g[WASM_TABLE] as Record<string, WebAssembly.Module>, modules);
}

/** The table entries the wasm modules of `code` use (what an isolate needs of this realm's table). */
export function wasmModulesOf(code: WorkerCode): Record<string, WebAssembly.Module> {
  const out: Record<string, WebAssembly.Module> = {};
  for (const m of Object.values(code.modules))
    if (m instanceof WebAssembly.Module) out[wasmModuleKey(m)] = m;
    else if (typeof m === "object" && "wasm" in m && m.wasm instanceof WebAssembly.Module)
      out[wasmModuleKey(m.wasm)] = m.wasm;
  return out;
}

const compiled = new WeakMap<object, Promise<WebAssembly.Module>>();

/**
 * `code` with each `wasm` module compiled (asynchronously, once per bytes object: Kitesurf hands
 * the same ArrayBuffer to every page's Worker), so loaders put a compiled module in the realm's
 * table instead of the bytes as base64 text, which a large module makes slow to build, parse,
 * decode and compile synchronously on every load.
 */
export async function compileWasmModules(code: WorkerCode): Promise<WorkerCode> {
  let modules: WorkerCode["modules"] | undefined;
  for (const [name, m] of Object.entries(code.modules)) {
    if (typeof m !== "object" || !("wasm" in m) || !m.wasm) continue;
    if (m.wasm instanceof WebAssembly.Module) continue;
    const bytes = m.wasm;
    let p = compiled.get(bytes);
    if (!p) {
      p = WebAssembly.compile(bytes);
      compiled.set(bytes, p);
      p.catch(() => compiled.delete(bytes));
    }
    modules ??= { ...code.modules };
    modules[name] = { ...m, wasm: await p };
  }
  return modules ? { ...code, modules } : code;
}

/**
 * The `fetch` loaded code sees, from `WorkerCode.globalOutbound`: omitted → the loader's own
 * (undefined: no override); `null` → every fetch throws; a Fetcher → each fetch goes through it.
 */
export function outboundFetch(code: WorkerCode): typeof fetch | undefined {
  const o = code.globalOutbound as { fetch?: typeof fetch } | null | undefined;
  if (o === undefined) return undefined;
  if (o === null)
    return (async () => {
      throw new Error(
        "This worker is not permitted to access the internet via global functions like fetch(). It must use capabilities (such as bindings in 'env') to talk to the outside world.",
      );
    }) as typeof fetch;
  if (typeof o.fetch === "function")
    return ((input: RequestInfo | URL, init?: RequestInit) =>
      o.fetch!(input, init)) as typeof fetch;
  throw new TypeError("globalOutbound must be null or a Fetcher");
}

/** Where the `console` of loaded code writes (the host forwards to the real console too). */
export type LogSink = (level: string, args: unknown[]) => void;

/** Compiles a WorkerCode into a module namespace (host specific: esbuild on Node, webrun-modules in browsers). */
export type ModuleLoader = (
  id: string,
  code: WorkerCode,
  logs?: LogSink,
  /** Aborted when the handle is disposed: a loader that runs code in an isolate ends it. */
  signal?: AbortSignal,
  limits?: LoadedLimits,
) => Promise<Record<string, unknown>>;

/** What each Worker a loader binding loads may use (`worker_loaders[].limits`). */
export interface LoadedLimits {
  /**
   * The memory of one loaded Worker, in MiB: its heap, and its ArrayBuffers and Wasm memories. Over
   * it, the Worker ends as on workerd (its calls reject with `MEMORY_LIMIT_EXCEEDED`); its loader
   * and the other Workers go on. 0: no limit. Absent: the host's default.
   */
  memoryMb?: number;
}

/**
 * The Worker Loader binding (`worker_loaders` in wrangler config): runtime-loaded code,
 * cached by id; the callback runs only when the id is not loaded yet.
 */
/**
 * workerd's `enhanced_error_serialization` for loaded code: its own compatibility date and flags
 * decide (on from 2026-04-21, off with `legacy_error_serialization`).
 */
export function loadedEnhancedErrors(code: WorkerCode): boolean {
  return enhancedErrorSerialization(loadedCompat(code));
}

/** A loaded Worker's own compatibility date and flags, as a configuration (compat-flags.ts). */
export function loadedCompat(code: WorkerCode): CompatConfig {
  return {
    compatibility_date: code.compatibilityDate,
    compatibility_flags: code.compatibilityFlags,
  };
}

/**
 * What `require()` in the CommonJS modules of `code` does, as on workerd: by the code's own
 * compatibility date and flags, and whether each module it requires is an ES module (a string
 * or `{ js }` entry; `{ cjs }`, text, JSON, data and wasm modules are not).
 */
export function commonJsRequireOf(code: WorkerCode): CommonJsRequire {
  const esModules = new Set<string>();
  for (const [name, m] of Object.entries(code.modules))
    if (
      typeof m === "string" ||
      (typeof m === "object" &&
        !(m instanceof WebAssembly.Module) &&
        ("js" in m || "esModule" in m))
    )
      esModules.add(name);
  return {
    policy: requirePolicyOf(
      compileCompatibilityFlags(code.compatibilityDate, code.compatibilityFlags),
    ),
    esModules,
  };
}

/**
 * The env code loaded into its loader's realm reads: each Fetcher in it builds its requests and
 * follows their redirects under the code's own date and flags (`fetcherUnder`), as workerd's
 * Fetcher does in the isolate that calls it (statewalker/cellb.dev#609). Code in an isolate of
 * its own calls its loader's Fetchers through its port, which reads them (isolate/host.ts).
 */
function inRealmEnv(code: WorkerCode): Record<string, unknown> {
  const policy = requestPolicyOf(loadedCompat(code));
  return Object.fromEntries(
    Object.entries(code.env ?? {}).map(([k, v]) => [k, fetcherUnder(v, policy)]),
  );
}

export function workerLoader(
  load: ModuleLoader,
  opts: {
    classes?: ModuleLoader;
    /** The loading Worker's `enhanced_error_serialization`: how its arguments cross. */
    enhancedErrors?: boolean;
    /** The loading Worker's compatibility flags its entrypoints' `fetch` follows redirects under. */
    redirects?: RedirectPolicy;
    limits?: LoadedLimits;
  } = {},
) {
  const parentEnhanced = !!opts.enhancedErrors;
  const LoaderRequest = requestClassOf(opts.redirects);
  // With isolated loading, Durable Object classes (facets) still load in this realm.
  const classCache = new Map<string, Promise<{ module: Record<string, unknown>; env: unknown }>>();
  type Loaded = {
    module: Record<string, unknown>;
    env: unknown;
    /** ctx.exports of the loaded code (empty for an isolated module: the isolate builds its own). */
    exports: Record<string, unknown>;
    code: WorkerCode;
    logs: TailLog[];
  };
  const cache = new Map<string, Promise<Loaded>>();
  // Each load's controller: dispose() aborts it, which ends its isolate, loaded or still loading.
  const ending = new WeakMap<Promise<Loaded>, AbortController>();
  // Each id's generation moves on when its cached load leaves the cache, so a handle that took
  // an earlier one cannot end the isolate the id has loaded since.
  const generations = new Map<string, number>();
  const generation = (id: string) => generations.get(id) ?? 0;
  const forget = (id: string, p: Promise<Loaded>) => {
    if (cache.get(id) !== p) return;
    cache.delete(id);
    generations.set(id, generation(id) + 1);
  };
  // The last generation of each id that ended over its memory limit: a handle taken by then keeps
  // failing, as on workerd, where a handle is of the one isolate; a new get() loads the code again.
  const overMemory = new Map<string, { generation: number; error: Error }>();
  let anonymous = 0;
  const loader = {
    /** Compiles and runs code without the id cache (a fresh Worker per call). */
    load(code: WorkerCode) {
      return loader.get(
        `__load-${++anonymous}-${Math.random().toString(36).slice(2)}`,
        () => code,
        false,
      );
    },
    get(id: string, getCode: () => WorkerCode | Promise<WorkerCode>, cached = true) {
      let own: Promise<Loaded> | undefined; // load(): memoized per handle, not in the id cache
      let disposed: Error | undefined; // load(): its handle was disposed, so it is not loaded again
      let gen = generation(id); // get(): the id's generation this handle last used
      /** The load `p` failed, or its isolate ended, for `reason`. */
      const ended = (p: Promise<Loaded>, reason: unknown) => {
        if (cached) {
          if (isMemoryLimit(reason) && cache.get(id) === p)
            overMemory.set(id, { generation: generation(id), error: reason as Error });
          return forget(id, p);
        }
        if (own !== p) return;
        if (isMemoryLimit(reason)) disposed = reason as Error;
        own = undefined;
      };
      const loaded = () => {
        if (disposed) return Promise.reject(disposed);
        const over = cached ? overMemory.get(id) : undefined;
        if (over && gen <= over.generation) return Promise.reject(over.error);
        gen = generation(id);
        let p = cached ? cache.get(id) : own;
        if (!p) {
          const ctl = new AbortController();
          p = (async () => {
            const code = await getCode();
            checkWorkerCode(code);
            const logs: TailLog[] = [];
            const sink: LogSink = (level, message) =>
              logs.push({ level, message, timestamp: Date.now() });
            const module = await load(id, code, sink, ctl.signal, opts.limits);
            // Its isolate ended (`abortIsolate()`, out of memory): the next get() of this id loads it again.
            (
              (module as Record<symbol, unknown>)[ON_ABORT] as
                | ((forget: (reason: unknown) => void) => void)
                | undefined
            )?.((reason) => ended(p!, reason));
            const isolated = (module as Record<symbol, unknown>)[ISOLATED] !== undefined;
            const env = isolated ? (code.env ?? {}) : inRealmEnv(code);
            // Its own Fetchers follow its own date and flags too (statewalker/cellb.dev#609).
            const exports = ctxExports(
              module,
              env,
              {},
              requestPolicyOf(loadedCompat(code)),
              loadedEnhancedErrors(code),
            );
            return { module, env, exports, code, logs };
          })();
          ending.set(p, ctl);
          p.catch((e) => ended(p!, e));
          if (cached) cache.set(id, p);
          else own = p;
        }
        return p;
      };
      /**
       * Runs one invocation of loaded code, then hands its logs/exceptions to the Tail Workers.
       * Returns the run's result as is (an RpcPromise stays one, for pipelining).
       */
      const traced = (
        l: Loaded,
        on: { request: Request } | { rpcMethod: string },
        run: () => unknown,
      ): unknown => {
        const from = l.logs.length;
        const t0 = Date.now();
        let r: unknown;
        try {
          r = run();
        } catch (e) {
          r = Promise.reject(e);
        }
        const report = (exceptions: TailEvent["exceptions"]) => {
          const event: TailEvent = {
            scriptName: id,
            outcome: exceptions.length ? "exception" : "ok",
            eventTimestamp: t0,
            event:
              "request" in on
                ? { request: { url: on.request.url, method: on.request.method } }
                : { rpcMethod: on.rpcMethod },
            logs: l.logs.splice(from),
            exceptions,
            diagnosticsChannelEvents: [],
          };
          for (const t of l.code.tails ?? []) void Promise.resolve(t.tail([event])).catch(() => {});
        };
        Promise.resolve(r).then(
          () => report([]),
          (e) =>
            report([
              {
                name: (e as Error)?.name ?? "Error",
                message: String((e as Error)?.message ?? e),
                timestamp: Date.now(),
              },
            ]),
        );
        return r;
      };
      return {
        getDurableObjectClass(name: string, options: { props?: unknown } = {}) {
          // The facets made of the class get these props as `ctx.props` (workerd's
          // DurableObjectClass with props); they cross now, as workerd serializes them.
          const props = options.props === undefined ? undefined : cross(options.props);
          const classesLoaded = () => {
            let p = classCache.get(id);
            if (!p) {
              p = (async () => {
                const code = await getCode();
                checkWorkerCode(code);
                return { module: await opts.classes!(id, code), env: inRealmEnv(code) };
              })();
              classCache.set(id, p);
            }
            return p;
          };
          return classHandle(async () => {
            if (!opts.classes) {
              const iso = (await loaded()).module[ISOLATED as unknown as string] as
                | ((name: string) => IsolatedClass)
                | undefined;
              if (iso) return { isolated: iso(name), ...(props === undefined ? {} : { props }) };
            }
            const { module, env } = opts.classes ? await classesLoaded() : await loaded();
            const cls = module[name];
            if (typeof cls !== "function")
              throw new Error(`Loaded worker "${id}" does not export class "${name}"`);
            return {
              cls: cls as DurableObjectClass,
              env,
              ...(props === undefined ? {} : { props }),
            };
          });
        },
        /**
         * Releases the loaded Worker. Its isolate ends now, as in workerd: its calls in flight
         * reject, and a Worker that never yields stops. For `get(id)`, the id leaves the cache and
         * a later get() loads the code again; a `load()`ed Worker's handle refuses later calls.
         */
        dispose() {
          let p: Promise<Loaded> | undefined;
          if (cached) {
            // A handle of an earlier generation has nothing left to end: its isolate is gone.
            if (gen !== generation(id)) return;
            p = cache.get(id);
            if (p) forget(id, p);
          } else {
            p = own;
            own = undefined;
            disposed = new Error(`loaded Worker "${id}" was disposed`);
          }
          // Loaded or still loading, its isolate ends now (an in-realm module has none).
          if (p) ending.get(p)?.abort(new Error(`loaded Worker "${id}" was disposed`));
        },
        getEntrypoint(name = "default", options: { props?: unknown } = {}) {
          // Props cross now (workerd serializes them here): a refusal is a rejected promise,
          // so `await` and `assert.rejects` see it.
          try {
            cross(options.props);
          } catch (e) {
            const refused = Promise.reject(e);
            refused.catch(() => {});
            return refused as never;
          }
          const entrypoint: Record<string, unknown> = new Proxy(
            {},
            {
              get(_t, prop) {
                if (prop === REFUSE) return DYNAMIC_ENTRYPOINT;
                if (prop === "then" || typeof prop === "symbol") return undefined;
                // workerd's `dup()`: this entrypoint holds nothing to release, so it is itself.
                if (prop === "dup") return () => entrypoint;
                return (...args: unknown[]) => {
                  // Boxed, so awaiting the load does not await the call: calls on its
                  // RpcPromise are pipelined.
                  const run = loaded().then((l) => {
                    const stub = entrypointStub(
                      l.module[name],
                      l.env,
                      options.props,
                      l.exports,
                      opts.redirects,
                      { args: parentEnhanced, results: loadedEnhancedErrors(l.code) },
                    );
                    // The loading Worker's Request, which checks its `redirect` and keeps a
                    // buffer to send again on a redirect (statewalker/cellb.dev#532).
                    const request =
                      prop === "fetch"
                        ? new LoaderRequest(args[0] as RequestInfo, args[1] as RequestInit)
                        : undefined;
                    // An event of the loaded Worker, not of its caller (setLoadedEventScope).
                    const scope = loadedEventScope(l.module);
                    return {
                      r: traced(l, request ? { request } : { rpcMethod: String(prop) }, () =>
                        scope(() => stub[prop as string](...(request ? [request] : args))),
                      ),
                    };
                  });
                  return rpcPromise(
                    run.then((b) => b.r),
                    (path, a) => run.then((b) => pipeTo(b.r, path, a)),
                  );
                };
              },
            },
          );
          return entrypoint;
        },
      };
    },
  };
  return loader;
}
