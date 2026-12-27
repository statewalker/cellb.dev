/**
 * The isolate side: loads the Worker code in THIS realm and serves fetch/RPC for the host.
 * `importCode` is realm specific (data: URL of a bundle on Node, a site URL in browsers).
 */
import { registerWasmModules } from "../bindings/worker-loader.js";
import {
  type DispatchExceptionPolicy,
  setRealmWorkerDispatch,
  type WorkerDispatch,
  workerDispatch,
} from "../core/dispatch-exceptions.js";
import { ctxExports, entrypointStub, type HostedFacets } from "../core/handles.js";
import type { DurableObjectId } from "../core/id.js";
import { GLOBAL_SCOPE_MESSAGE, inIoContext, newIoContext } from "../core/io-context.js";
import { MEMORY_LIMIT_EXCEEDED } from "../core/memory-limit.js";
import { runInDurableObject } from "../core/namespace.js";
import type { StorageFormat } from "../core/object-tables.js";
import { type CellRuntime, createCellRuntime, type WorkerModule } from "../core/runtime.js";
import type { Lease, LeaseHandle, OpenCellSql } from "../ports.js";
import { ABORT_ISOLATE } from "../project/cloudflare-workers.js";
import { afterMicrotasks, realmWorkerScope } from "../project/worker-scope.js";
import { CfWebSocket } from "../ws/server.js";
import { WorkersRequest } from "../ws/workers-fetch.js";
import { type FetchTarget, isolatePort, type PortLike } from "./protocol.js";

export function serveIsolate(
  port: PortLike,
  importCode: (
    load: any,
    logs: (level: string, args: unknown[]) => void,
  ) => Promise<Record<string, unknown>>,
  opts: {
    patchConsole?: boolean;
    /**
     * The loaded Worker's global scope as an event target (a browser realm's `globalThis`), where
     * its listeners' exceptions are reported; default, one of its own.
     */
    global?: EventTarget;
    /**
     * Storage for Durable Object classes run INSIDE this isolate (facets of loaded code):
     * each facet is a cell of an isolate-local runtime, with its own SQLite. `host.key` gives
     * an isolate-local cell key's key in the host (the parent's facet key,
     * `<Class>/<id>/facets/<segment>`, and its own facets' beneath it), once the host attached
     * it; `host.removesFacets` whether the host removes a deleted facet's files (its own
     * facets' then go too, else they are emptied).
     */
    openSql?: (
      load: any,
      hostKey: (cellKey: string) => string | undefined,
      host: { removesFacets(cellKey: string): boolean },
    ) => OpenCellSql | Promise<OpenCellSql>;
    /** This realm's memory in bytes, `live` after a full garbage collection; for a memory limit. */
    memory?: { used(): number; live(): number };
  } = {},
) {
  let module: Record<string, unknown> = {};
  const runtimes = new Map<string, CellRuntime>();
  // Facet logging through the host: the isolate-local cell key → the facet's key in the
  // root's storage (celld: <root>/facets/<sha>) and the root's epoch.
  const facetKeys = new Map<string, { key: string; epoch?: number; removesFacets?: boolean }>();
  const images = new Map<number, () => unknown>();
  let nextImage = 0;
  // A facet of an attached facet (`<Class>/<id>/facets/<segment>…` here) is the same path below
  // the attached one's key in the host, under its root's epoch.
  const hostLogged = (internal: string) => {
    const own = facetKeys.get(internal);
    if (own) return own;
    const at = internal.indexOf("/facets/");
    const root = at < 0 ? undefined : facetKeys.get(internal.slice(0, at));
    return root && { ...root, key: root.key + internal.slice(at) };
  };
  // What the host attached each facet with, by its isolate-local cell key: its `ctx.props` (its
  // class handle's), and where the facets it starts from the host's classes run (the host).
  const facetProps = new Map<string, unknown>();
  const facetHosted = new Map<string, HostedFacets>();
  /** The host's runner for the facets an object here starts from the host's classes. */
  const hostedOf = (internal: string) => {
    const at = internal.indexOf("/facets/");
    const hosted = facetHosted.get(at < 0 ? internal : internal.slice(0, at));
    const key = hostLogged(internal)?.key;
    if (!hosted || key === undefined)
      throw new Error("a facet of a class of the host's needs a parent the host attached");
    return { hosted, key };
  };
  const facetsElsewhere: HostedFacets = {
    call(parentKey, name, cls, method, args) {
      const { hosted, key } = hostedOf(parentKey);
      return hosted.call(key, name, cls, method, args);
    },
    fetch(parentKey, name, cls, req) {
      const { hosted, key } = hostedOf(parentKey);
      return hosted.fetch(key, name, cls, req);
    },
    abort(parentKey, name, reason) {
      const { hosted, key } = hostedOf(parentKey);
      return hosted.abort(key, name, reason);
    },
    delete(parentKey, name) {
      const { hosted, key } = hostedOf(parentKey);
      return hosted.delete(key, name);
    },
    close(parentKey, name) {
      const { hosted, key } = hostedOf(parentKey);
      return hosted.close(key, name);
    },
  };
  // The format of the root the facets were first attached under: their tables and the segments
  // of their own facets follow it.
  let runtimeFormat: StorageFormat | undefined;
  const durability = {
    capturePages: true,
    async committed(cellKey: string, info: any) {
      const f = hostLogged(cellKey);
      if (!f) return;
      const token = ++nextImage;
      if (typeof info.image === "function") images.set(token, info.image);
      try {
        await call({
          type: "durable",
          op: "committed",
          cellKey: f.key,
          info: {
            seq: info.seq,
            pages: info.pages,
            epoch: f.epoch,
            image: typeof info.image === "function" ? token : info.image,
          },
        });
      } finally {
        images.delete(token);
      }
    },
  };
  const backup = {
    async load(cellKey: string) {
      const f = hostLogged(cellKey);
      return f
        ? ((await call({ type: "durable", op: "load", cellKey: f.key })) as Uint8Array | undefined)
        : undefined;
    },
    async save() {},
  };
  // The host holds the root's lease and attaches each facet with its epoch: handing that epoch
  // out as the facet's own lease makes its ObjectHost rebuild the local database from the
  // bucket when it opens, as a root does under a lease (a pool kept from an earlier ownership
  // is older than what other nodes wrote since). Without an epoch, the local file stays primary.
  const ownership: Lease = {
    async tryAcquire(cellKey) {
      const lost = new AbortController().signal; // fencing stays with the root's lease, in the host
      return {
        name: cellKey,
        epoch: hostLogged(cellKey)?.epoch,
        lost,
        release: async () => {},
      } as LeaseHandle;
    },
  };
  let loadMsg: any;
  // The loaded code's `enhanced_error_serialization` (the load names it): how errors cross its
  // JS RPC and its facets' storage, here as in the host.
  let enhancedErrors = false;
  // This realm's Worker, by the loaded code's own flags (the load names them): its listeners'
  // exceptions under its spec_compliant_dispatch_exceptions, and each call an I/O context of its
  // own binding AsyncLocalStorage functions under its bind_asynclocalstorage_snapshot_to_request,
  // as workerd runs each call into a loaded Worker (statewalker/cellb.dev#600).
  let dispatch: WorkerDispatch | undefined;
  let bindsAsyncLocalStorage = false;
  const asEvent = <R>(fn: () => R): R =>
    inIoContext(newIoContext({ actor: false, bindsAsyncLocalStorage }), fn);
  let sql: Promise<OpenCellSql> | undefined;
  const objectRuntime = async (className: string) => {
    let rt = runtimes.get(className);
    if (!rt) {
      if (!opts.openSql)
        throw new Error("this isolate cannot host Durable Object classes (no storage)");
      sql ??= Promise.resolve(
        opts.openSql(loadMsg, (k) => hostLogged(k)?.key, {
          removesFacets: (k) => !!hostLogged(k)?.removesFacets,
        }),
      );
      const openSql = await sql;
      if (runtimes.has(className)) return runtimes.get(className)!;
      if (typeof module[className] !== "function")
        throw new Error(`Loaded worker does not export class "${className}"`);
      rt = createCellRuntime({
        worker: { ...(module as WorkerModule), default: {} },
        // The loaded Worker's own module: `ctx.exports` here and its `exports` are one Worker's.
        exportedModule: module as WorkerModule,
        durableObjects: { [className]: { className } },
        openSql,
        ...(runtimeFormat ? { format: runtimeFormat } : {}),
        vars: env, // the loaded Worker's env: plain values and host stubs
        storage: { durability, backup, ownership },
        facets: true, // rows move to this run's scope on open, as celld does for facets
        ...(dispatch ? { dispatch } : {}),
        bindAsyncLocalStorageSnapshot: bindsAsyncLocalStorage,
        ctxPropsOf: (key) => facetProps.get(key),
        facetsElsewhere,
        enhancedErrors,
        ctxIdOf: (key) => {
          const name = idNames.get(key);
          return name === undefined
            ? undefined
            : (rt!.env[className] as { idFromName(n: string): DurableObjectId }).idFromName(name);
        },
      });
      runtimes.set(className, rt);
    }
    return rt;
  };
  let env: Record<string, unknown> = {};
  let exports: Record<string, unknown> = {};
  // The loaded Worker is this realm's own: its `cloudflare:workers` reads `env` and `exports` here.
  const scope = realmWorkerScope();
  // The name of the `id` a facet was given by `ctx.facets.get`, by its isolate-local cell key:
  // the facet's `ctx.id` (partyserver's `this.name`). Two facets may be given the same id; each
  // keeps its own object and storage, addressed by the parent's facet cell key.
  const idNames = new Map<string, string>();
  // A facet of loaded code: the object lives here, named by the parent's facet cell key.
  const facet = async (className: string, cellKey: string) => {
    const rt = await objectRuntime(className);
    const ns = rt.env[className] as {
      getByName(n: string): any;
      idFromName(n: string): { toString(): string };
    };
    return { rt, stub: ns.getByName(cellKey), key: `${className}/${ns.idFromName(cellKey)}` };
  };
  const exported = (name: string, props?: unknown) => {
    const target = module[name];
    if (target === undefined) throw new Error(`Loaded worker does not export "${name}"`);
    return entrypointStub(target, env, props, exports, undefined, enhancedErrors);
  };
  // The most this realm may hold, once a load with a memory limit says so.
  let memoryBytes = Number.POSITIVE_INFINITY;
  /**
   * As a call of loaded code ends, as workerd as it leaves the isolate: over the limit, garbage
   * not counted, the host ends this isolate, and the call rejects. Code that does not yield ends
   * by what the realm itself was started with (`spawn`).
   */
  const withinMemory = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } finally {
      if (opts.memory && opts.memory.used() > memoryBytes && opts.memory.live() > memoryBytes) {
        void call({ type: "overMemory" }).catch(() => {});
        // biome-ignore lint/correctness/noUnsafeFinally: over its limit, the call has no other end
        throw new Error(MEMORY_LIMIT_EXCEEDED);
      }
    }
  };
  const fetchTarget = (t: FetchTarget, req: Request): Promise<Response> =>
    withinMemory(async () =>
      "className" in t
        ? (await facet(t.className, t.cellKey)).stub.fetch(req)
        : asEvent(() => exported(t.name, t.props).fetch(req)),
    );
  const handle = async (m: any) => {
    if (m.type === "load") {
      if (m.memoryMb && opts.memory) {
        // What the realm uses before the loaded code is not the Worker's.
        memoryBytes = opts.memory.used() + m.memoryMb * 2 ** 20;
      }
      loadMsg = m;
      env = m.env; // host bindings arrive as stubs: every call goes back to the host
      enhancedErrors = !!m.enhancedErrors;
      bindsAsyncLocalStorage = m.bindsAsyncLocalStorage === true;
      dispatch = workerDispatch({
        policy: (m.dispatchExceptions as DispatchExceptionPolicy | undefined) ?? "report",
        ...(opts.global ? { global: opts.global } : {}),
        name: "loaded Worker",
        // This realm's global object is the loaded Worker's: its `on<type>` properties are its
        // global scope's handlers (statewalker/cellb.dev#598).
        handlers: globalThis,
      });
      setRealmWorkerDispatch(dispatch);
      // Logs go to the host (Tail Workers, and the host prints them): through the global
      // console, or — where the realm has other code that logs — a console scoped to the
      // loaded modules (importCode receives the sink).
      const sink = (level: string, args: unknown[]) =>
        call({ type: "log", level, args: safe(args) }).catch(() => {});
      if (opts.patchConsole !== false)
        for (const level of ["log", "info", "warn", "error", "debug"] as const)
          console[level] = (...args: unknown[]) => sink(level, args);
      // A Request as workerd's: its headers may hold any text (statewalker/cellb.dev#530).
      if (m.outbound === "fetcher")
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
          outbound(new WorkersRequest(input, init))) as typeof fetch;
      if (m.outbound === "blocked")
        globalThis.fetch = (async () => {
          throw new Error(
            "This worker is not permitted to access the internet via global functions like fetch(). It must use capabilities (such as bindings in 'env') to talk to the outside world.",
          );
        }) as typeof fetch;
      if (m.wasm) registerWasmModules(m.wasm); // compiled by the host (Node: wasmModulesOf)
      // The realm's fetch(), as set for the load, is the loaded Worker's: refused at its global
      // scope (until the scope is bound below), as workerd's.
      const loadFetch = globalThis.fetch;
      globalThis.fetch = function fetch(input: RequestInfo | URL, init?: RequestInit) {
        if (scope.atGlobalScope) return Promise.reject(new Error(GLOBAL_SCOPE_MESSAGE));
        return loadFetch(input, init);
      } as typeof fetch;
      scope.bind({ env, exports }, true); // read while the module is evaluated
      module = await importCode(m, sink);
      // The microtasks the module queued run at its global scope too.
      await afterMicrotasks();
      // Its own Fetchers follow its own date and flags (statewalker/cellb.dev#609).
      exports = ctxExports(module, env, {}, m.requests, enhancedErrors);
      scope.bind({ env, exports });
      return Object.fromEntries(Object.entries(module).map(([k, v]) => [k, typeof v]));
    }
    if (m.type === "image") return await images.get(m.token)?.();
    // The host is stopping this isolate: the sockets served here hear 1001 first. A 101 carries
    // its early frames, so a socket's close normally goes straight to its client; only a client
    // end that had sent unacknowledged frames before its hand-over keeps a relay here
    // (takeClientEnd), and the answer waits a macrotask so that relay forwards the 1001 before
    // the host terminates the isolate.
    if (m.type === "goAway") {
      CfWebSocket.goAway("the loaded Worker stopped");
      return await new Promise((r) => setTimeout(r, 0));
    }
    if (m.type === "object") {
      if (m.op === "attach" && m.format) runtimeFormat ??= m.format;
      const { rt, stub, key } = await facet(m.className, m.cellKey);
      if (m.op === "attach") {
        facetKeys.set(key, { key: m.cellKey, epoch: m.epoch, removesFacets: m.removesFacets });
        if (typeof m.idName === "string") idNames.set(key, m.idName);
        if (m.props === undefined) facetProps.delete(key);
        else facetProps.set(key, m.props);
        if (m.hosted) facetHosted.set(key, m.hosted);
        return;
      }
      if (m.op === "call") return stub[m.method](...m.args);
      if (m.op === "restart") return rt.restartObject(key);
      // The facet's next class runs elsewhere (#500): its database closes here, kept.
      if (m.op === "close") {
        await rt.closeObject(key);
        return (await sql)?.letGo?.(key);
      }
      // Deleted in the host: the facet's database and its facets' close; the host removes their
      // files, and attaches it again when it is next used.
      if (m.op === "end") {
        await rt.closeObject(key);
        facetKeys.delete(key);
        idNames.delete(key);
        facetProps.delete(key);
        facetHosted.delete(key);
        return;
      }
      if (m.op === "delete") {
        await runInDurableObject(
          stub,
          (_o: unknown, ctx: { storage: { deleteAll(): Promise<void> } }) =>
            ctx.storage.deleteAll(),
        );
        return rt.restartObject(key);
      }
      throw new Error(`unknown object op ${m.op}`);
    }
    if (m.type === "call") return asEvent(() => exported(m.name, m.props)[m.method](...m.args));
    throw new Error(`unknown isolate message ${m.type}`);
  };
  const { call, outbound } = isolatePort(
    port,
    (m: any) => withinMemory(() => handle(m)),
    fetchTarget,
  );
  // `abortIsolate()`: the host ends this isolate. The caller sees workerd's error: the call that
  // aborted rejects with it, as do the host's calls in flight (the host closes the port with it).
  (globalThis as Record<symbol, unknown>)[ABORT_ISOLATE] = (reason: unknown): never => {
    const reference = crypto.randomUUID().replace(/-/g, "").slice(0, 24);
    void call({ type: "abort", reason: String(reason ?? ""), reference }).catch(() => {});
    throw new Error(`internal error; reference = ${reference}`);
  };
}

const safe = (args: unknown[]) =>
  args.map((a) => {
    try {
      return structuredClone(a);
    } catch {
      return String(a);
    }
  });
