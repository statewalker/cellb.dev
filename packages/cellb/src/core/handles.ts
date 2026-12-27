import type { ValueCodec } from "../ports.js";
import { immutableHeaders, isImmutableHeaders, WorkersHeaders } from "../ws/fetch-text.js";
import type { RequestSignalFlags } from "../ws/request-signal.js";
import {
  FETCH_UNDER,
  type FetchUnder,
  fetchThrough,
  type RedirectPolicy,
  receivedRequest,
  rpcCopy,
} from "../ws/workers-fetch.js";
import type { AsyncRoot } from "./async-context.js";
import { calledRequest } from "./closing-signal.js";
import {
  asExecutionContext,
  isRpcTarget,
  isWorkerEntrypoint,
  isWorkflowEntrypoint,
} from "./durable-object.js";
import {
  isDomException,
  isNativeError,
  rpcError,
  type ThrownAcrossRpcOptions,
  thrownAcrossRpc,
} from "./error-serialization.js";
import type { StorageFormat } from "./object-tables.js";
import { resourceType } from "./resource-type.js";
import type { DurableObjectState } from "./state.js";

export type DurableObjectClass = new (ctx: DurableObjectState, env: any) => any;

/**
 * A class handle — what `worker.getDurableObjectClass(name)` (Worker Loader) and
 * `ctx.exports.App` return, and what `ctx.facets.get(name, () => ({ class }))` accepts.
 * Resolution may be asynchronous (loaded code is compiled on first use).
 */
export interface ClassHandle {
  readonly __cellsClassHandle: true;
  resolve(): Promise<
    | { cls: DurableObjectClass; env: unknown; props?: unknown; worker?: ClassWorker }
    | { isolated: IsolatedClass; props?: unknown }
    | { remote: ClassHandle }
  >;
}

/**
 * What an object has from its class's Worker, wherever it runs: a facet of another Worker's class
 * has that Worker's `ctx.exports`, flags and stored stubs, not its parent's
 * (statewalker/cellb.dev#651).
 */
export interface ClassWorker {
  exports: Record<string, unknown>;
  classOf: (storage: string) => string;
  codec: ValueCodec;
  asyncRoot: AsyncRoot;
  bindsAsyncLocalStorage: boolean;
  enhancedErrors: boolean;
  redirects: RedirectPolicy | undefined;
  requestSignal: RequestSignalFlags | undefined;
  sqlExtensions: string[] | undefined;
  deleteAllPreservesAlarm: boolean | undefined;
  sqlExperimental: boolean | undefined;
}
const classWorkers = new WeakMap<object, ClassWorker>();
/** Records the Worker whose `ctx.exports` is `worker.exports`, for the class handles it gives. */
export function registerClassWorker(worker: ClassWorker): void {
  classWorkers.set(worker.exports, worker);
}

/** Key of the isolate's class factory on a module facade (see getDurableObjectClass). */
export const ISOLATED = Symbol.for("cellb.isolated-classes");
/**
 * On a loaded Worker's module whose isolate can end (`abortIsolate`, out of memory): registers what to do when
 * it does (the Worker Loader forgets the module, so the next `get()` loads the code again).
 */
export const ON_ABORT = Symbol.for("cellb.on-abort");

/** Runs one call into a loaded Worker as an event of its own (`setLoadedEventScope`). */
export type LoadedEventScope = <R>(fn: () => R) => R;

/**
 * How a call into a Worker's entrypoint runs: as a request of the callee's own (its I/O context,
 * its rejections), as workerd starts one for each call through `ctx.exports` or a service
 * binding (statewalker/cellb.dev#597).
 */
export type EntrypointScope = <R>(fn: () => R) => R;

const eventScopes = new WeakMap<object, LoadedEventScope>();

/**
 * For a loaded Worker's module that runs in its caller's realm: how a call into it runs, as an
 * event of the loaded Worker (its own I/O context and listener exceptions), not of its caller.
 */
export function setLoadedEventScope(module: object, scope: LoadedEventScope): void {
  eventScopes.set(module, scope);
}

/** How a call into `module` runs (`setLoadedEventScope`), else as it is. */
export function loadedEventScope(module: object): LoadedEventScope {
  return eventScopes.get(module) ?? ((fn) => fn());
}

/** What the host tells an isolate about the facets of one root it attaches. */
export interface IsolatedFacetOptions {
  /** The root's storage format: the facets' tables and segments follow it. */
  format?: StorageFormat;
  /**
   * Whether a deleted facet's files go (workerd's layout on a local store, no log): the
   * isolate then removes its own facets' files too, else it empties them.
   */
  removesFacets?: boolean;
  /** The facet's `ctx.props` (its class handle's, workerd's DurableObjectClass with props). */
  props?: unknown;
  /**
   * Runs the facets that the facet, or one of its own facets, starts from a class of the host's
   * realm (a handle the host passed in): in the host, beneath the facet's key.
   */
  hosted?: HostedFacets;
}

/**
 * Facets of one realm's classes that a facet in another realm (an isolate's) starts: each named
 * by its parent's cell key in this realm and its name, run here as the parent's own facets
 * would be (core/object-host.ts).
 */
export interface HostedFacets {
  call(
    parentKey: string,
    name: string,
    cls: ClassHandle,
    method: string,
    args: unknown[],
  ): Promise<unknown>;
  fetch(parentKey: string, name: string, cls: ClassHandle, req: Request): Promise<Response>;
  abort(parentKey: string, name: string, reason?: unknown): Promise<void>;
  delete(parentKey: string, name: string): Promise<void>;
  /**
   * The facet's next class runs in the caller's realm: its instance here goes and its database
   * closes (after an abort's settling), so the caller's realm opens it alone.
   */
  close(parentKey: string, name: string): Promise<void>;
}

/** A Durable Object class that runs in an isolate: its instances and storage live there. */
export interface IsolatedClass {
  fetch(cellKey: string, req: Request): Promise<Response>;
  call(cellKey: string, method: string, args: unknown[]): Promise<unknown>;
  restart(cellKey: string): Promise<void>;
  /** Closes the facet's instance and database in the isolate (an aborted facet, #500). */
  close?(cellKey: string): Promise<void>;
  delete(cellKey: string): Promise<void>;
  /**
   * Tells the isolate which root epoch the facet's log is written under, and the name of the
   * `id` given to `ctx.facets.get` (the facet's `ctx.id.name`; none: the facet's cell key).
   */
  attach?(
    cellKey: string,
    epoch?: number,
    idName?: string,
    options?: IsolatedFacetOptions,
  ): Promise<void>;
  /**
   * Ends the facet for good in the isolate: its instance goes, its database and its facets'
   * close (the host then removes their files, as for a facet of its own class).
   */
  end?(cellKey: string): Promise<void>;
  /**
   * Registers what to do once the isolate ended (out of memory, aborted, disposed), at once if it
   * has: none of its facets answers any more. Their databases are closed once `gone` settles.
   * Returns what unregisters it.
   */
  ended?(f: (reason: unknown, gone: Promise<unknown>) => void): () => void;
}

export function classHandle(resolve: ClassHandle["resolve"]): ClassHandle {
  return { __cellsClassHandle: true, resolve };
}

export function isClassHandle(v: unknown): v is ClassHandle {
  return (
    !!v &&
    (typeof v === "object" || typeof v === "function") &&
    (v as ClassHandle).__cellsClassHandle === true
  );
}

/** Answered `true` by cellb's stubs: they cross by reference. */
export const STUB = Symbol.for("cellb.stub");
/**
 * Answered by a stub that `cross` made over a function or an `RpcTarget` in one realm: what it
 * stands for (`"a function"`, `"an RpcTarget"`), so a refusal can name the value the code passed.
 */
export const STUB_OF = Symbol.for("cellb.stub-of");
/** Answered by a value that may not cross, with workerd's reason. */
export const REFUSE = Symbol.for("cellb.refuse");
/** Answered by a stub or class handle that can be stored: the export it stands for. */
export const EXPORT = Symbol.for("cellb.export");
/** The export a storable stub or class handle stands for (`EXPORT`). */
export interface ExportRef {
  /** The export's name in its Worker (`ctx.exports[name]`). */
  readonly name: string;
  readonly props: unknown;
  /** A Durable Object class, not an entrypoint. */
  readonly cls?: boolean;
  /** The Worker whose export it is: its `ctx.exports`, or the name it is reached by. */
  readonly of: Record<string, unknown> | string;
}

// The realm's own classes (Worker code may see subclasses of them as its globals).
const NativeRequest = globalThis.Request;
const NativeResponse = globalThis.Response;
const NativeHeaders = globalThis.Headers;
const NativeReadableStream = globalThis.ReadableStream;

/**
 * A copy of `v` for a call in one realm, as workerd's RPC makes it: a ReadableStream is passed
 * as the receiver's end of it (rpcReadable), a Request or Response itself (its body moves with
 * it) unless the far side would see it otherwise (`rpcCopy`: its headers there are not
 * immutable, it has no URL), Headers are copied (an immutable one stays immutable), and anything
 * else is structured-cloned. `enhanced`: the sender's `enhanced_error_serialization`, `receiver`
 * the receiver's (a stream's cancel reason is the receiver's to send back).
 */
export function copyInRealm(v: unknown, _enhanced = false, receiver = _enhanced): unknown {
  if (v instanceof NativeHeaders) {
    const copy = new WorkersHeaders(v);
    return isImmutableHeaders(v) ? immutableHeaders(copy) : copy;
  }
  if (v instanceof NativeRequest || v instanceof NativeResponse) return rpcCopy(v);
  if (v instanceof NativeReadableStream) return rpcReadable(v, receiver);
  return structuredClone(v);
}

/** The error a stream's origin gets when its receiver over RPC cancels it (readable.c++). */
const RPC_RELEASED =
  "ReadableStream sent over RPC was canceled or released by the remote execution context.";

/**
 * The receiver's end of a ReadableStream sent over JS RPC: it reads the stream, and its cancel
 * reaches the stream's origin as workerd sends it back (statewalker/cellb.dev#350): the reason
 * copied without the stacks of its errors when the receiver serializes errors with
 * `enhanced_error_serialization`, else (and for a cancel with no reason, or one that cannot be
 * copied) the generic release error, since V8's own error encoding would carry the receiver's
 * stacks. `enhanced`: the receiver's mode.
 */
function rpcReadable(origin: ReadableStream, enhanced: boolean): ReadableStream {
  // Sent, the stream is the receiver's: locked at once, as workerd's pump locks it.
  const reader = origin.getReader();
  const open = () => reader;
  const reasonFor = (reason: unknown): unknown => {
    if (enhanced && reason !== undefined)
      try {
        return cross(reason, undefined, undefined, true);
      } catch {}
    return new Error(RPC_RELEASED);
  };
  return new NativeReadableStream(
    {
      async pull(controller) {
        const r = await open().read();
        if (r.done) controller.close();
        else controller.enqueue(r.value);
      },
      cancel(reason) {
        return open().cancel(reasonFor(reason));
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * What crosses a stub, as in workerd: functions, `RpcTarget`s, stubs and class handles by
 * reference (`ref` says what stands for one on the far side; in one realm, `inRealm`: a stub
 * over a function or an `RpcTarget`, the value itself for a stub or a class handle), arrays and
 * plain objects walked, anything else copied (`copy`; in one realm, `copyInRealm`). `enhanced`:
 * the sender's `enhanced_error_serialization`, which writes the errors; `receiver`: the
 * receiver's, which calls the stubs made here (their arguments in its mode, their results in
 * the sender's) and cancels the streams.
 */
export function cross<T>(
  v: T,
  ref?: (v: object) => unknown,
  copy: (v: unknown, enhanced?: boolean, receiver?: boolean) => unknown = copyInRealm,
  enhanced = false,
  receiver = enhanced,
): T {
  ref ??= (x) => inRealm(x, enhanced, receiver);
  if (v === undefined || v === null || (typeof v !== "object" && typeof v !== "function"))
    return copy(v, enhanced, receiver) as T;
  const refused = (v as Record<symbol, unknown>)[REFUSE];
  if (typeof refused === "string") throw new DOMException(refused, "DataCloneError");
  if (
    typeof v === "function" ||
    isRpcTarget(v) ||
    (v as Record<symbol, unknown>)[STUB] === true ||
    isClassHandle(v)
  )
    return ref(v) as T;
  if (Array.isArray(v)) return v.map((x) => cross(x, ref, copy, enhanced, receiver)) as T;
  if (Object.getPrototypeOf(v) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = cross(x, ref, copy, enhanced, receiver);
    return out as T;
  }
  // An error in the sender's mode (error-serialization.ts): what it holds crosses as any value.
  if (isNativeError(v) || isDomException(v))
    return rpcError(
      v,
      enhanced,
      (x) => cross(x, ref, copy, enhanced, receiver),
      (x) => copy(x, enhanced, receiver),
    ) as T;
  return copy(v, enhanced, receiver) as T;
}

/**
 * The error serialization of the two ends of a JS RPC call: the caller's writes the arguments,
 * the callee's the result and what it throws (`true`: `enhanced_error_serialization`).
 */
export interface ErrorModes {
  args: boolean;
  results: boolean;
}
/** One Worker's mode for both ends, or each end's own. */
export function errorModes(m: boolean | ErrorModes | undefined): ErrorModes {
  return typeof m === "object" ? m : { args: !!m, results: !!m };
}

/**
 * A value sent to an object on another node (cells-http, celld's tunnel), checked first: only
 * copies travel between nodes, so a function, `RpcTarget` or stub is refused, not sent as `{}`.
 */
export function toAnotherNode<T>(v: T): T {
  cross(
    v,
    () => {
      const e = new DOMException(
        "Functions, RpcTargets and stubs cannot be sent to another node: they pass by reference only within one runtime.",
        "DataCloneError",
      );
      // An own `name`, so it survives the error's trip back over the link.
      throw Object.defineProperty(e, "name", { value: e.name, enumerable: true });
    },
    (x) => x,
  );
  return v;
}

/** Where a call on an RpcPromise goes: the property path from its result, and the arguments. */
export type Pipe = (path: string[], args: unknown[]) => unknown;

/** Answered `true` by an RpcPromise (workerd's `instanceof RpcPromise`, core/rpc-stub.ts). */
export const RPC_PROMISE = Symbol.for("cellb.rpc-promise");
/** Carried by a stub's method property (workerd's `instanceof RpcProperty`). */
export const RPC_PROPERTY = Symbol.for("cellb.rpc-property");
/**
 * Answered `true` by a service binding's stub and a Durable Object's (workerd's `instanceof
 * ServiceStub`: both are `Fetcher`s).
 */
export const SERVICE_STUB = Symbol.for("cellb.service-stub");

/**
 * workerd's `Fetcher` (api/http.h), `ServiceStub` of `cloudflare:workers`: not constructible, and
 * `instanceof` answers for what is one of cellb's (`SERVICE_STUB`). A Durable Object's stub
 * inherits from its prototype (core/namespace.ts), as workerd's `DurableObject` stub type does.
 */
export const Fetcher = Object.values({
  // biome-ignore lint/complexity/useArrowFunction: a constructor, which `new` must reach
  Fetcher: function (): never {
    throw new TypeError("Illegal constructor");
  },
})[0] as unknown as { new (): never; prototype: object };
resourceType(Fetcher, "Fetcher");
Object.defineProperty(Fetcher, Symbol.hasInstance, {
  value: (v: unknown): boolean =>
    v != null &&
    (typeof v === "object" || typeof v === "function") &&
    (v as Record<symbol, unknown>)[SERVICE_STUB] === true,
});

/**
 * workerd's RpcPromise: what a call on a stub returns. It is awaited as a promise, and used
 * before it settles (promise pipelining): a property read gives the RpcPromise of that path,
 * and a call on a path goes through `pipe` at once, without waiting for `result`.
 */
export function rpcPromise(result: Promise<unknown>, pipe: Pipe): any {
  const at = (path: string[]): any => {
    let value: Promise<unknown> | undefined;
    // The result itself is a Promise-like object, not callable (node:assert calls a function
    // given to `rejects`); a property path is callable.
    return new Proxy(path.length ? () => {} : Object.create(Promise.prototype), {
      apply: (_t, _this, args) => rpcCall(() => pipe(path, args)),
      get(_t, prop) {
        if (prop === RPC_PROMISE) return true;
        if (prop === "then" || prop === "catch" || prop === "finally") {
          value ??= result.then((v) => path.reduce((o: any, k) => o[k], v));
          return value[prop].bind(value);
        }
        if (typeof prop === "symbol") return undefined;
        return at([...path, prop]);
      },
    });
  };
  return at([]);
}

/**
 * Runs a call and returns its result as an RpcPromise (`map` applies to the settled value);
 * calls on it go to the result: at once if the result is an RpcPromise itself, else once it
 * settles.
 */
export function rpcCall(call: () => unknown, map?: (v: unknown) => unknown): any {
  let r: unknown;
  try {
    r = call();
  } catch (e) {
    r = Promise.reject(e);
  }
  const result = Promise.resolve(r);
  return rpcPromise(map ? result.then(map) : result, (path, args) => pipeTo(r, path, args));
}

/**
 * Calls `path` of `r` (a value, a promise of one, or an RpcPromise) with `args`. With `caller`,
 * the request policy of the code that calls, a Fetcher's `fetch` reads that policy
 * (`FETCH_UNDER`): workerd's Fetcher follows the calling isolate's flags.
 */
export function pipeTo(
  r: unknown,
  path: string[],
  args: unknown[],
  caller?: RedirectPolicy,
): unknown {
  const callAt = (v: any) => {
    if (!path.length) return v(...args);
    const receiver = path.slice(0, -1).reduce((o, k) => o[k], v);
    const name = path[path.length - 1];
    const under = caller && name === "fetch" ? receiver?.[FETCH_UNDER] : undefined;
    if (typeof under === "function")
      return (under as FetchUnder)(caller)(...(args as Parameters<typeof fetch>));
    return receiver[name](...args);
  };
  return (r as Record<symbol, unknown>)?.[RPC_PROMISE]
    ? callAt(r)
    : Promise.resolve(r).then(callAt);
}

/**
 * What a function or an `RpcTarget` becomes on the far side of a call in one realm, as an
 * argument or in a result: a stub over it, as on workerd (callable, `dup()`,
 * `[Symbol.dispose]`, calls returning promises; statewalker/cellb.dev#387). Set by
 * ./rpc-stub.ts, which imports this module.
 */
let targetStub: (target: object, modes: ErrorModes) => unknown = (t) => t;
export function setTargetStub(wrap: (target: object, modes: ErrorModes) => unknown): void {
  targetStub = wrap;
}

/**
 * The prototype a stub of an object reports: workerd's `RpcStub.prototype`, by which capnweb
 * (`typeForRpc`) passes a workerd stub on as one rather than as a plain object. Set by
 * ./rpc-stub.ts.
 */
let stubPrototype: object = Object.prototype;
export function setStubPrototype(proto: object): void {
  stubPrototype = proto;
}
export const getStubPrototype = (): object => stubPrototype;

/**
 * In one realm: a stub over a function or an `RpcTarget`; a stub, a class handle or an
 * RpcPromise (pipelined: the callee awaits its value) is itself. A new stub's calls come from
 * the receiver (`receiver`: its mode writes their arguments) to the sender (`enhanced`: its
 * mode writes their results and what they throw).
 */
function inRealm(v: object, enhanced = false, receiver = enhanced): unknown {
  const marks = v as Record<symbol, unknown>;
  if (
    marks[STUB] === true ||
    marks[RPC_PROMISE] === true ||
    marks[RPC_PROPERTY] === true ||
    isClassHandle(v)
  )
    return v;
  return typeof v === "function" || isRpcTarget(v)
    ? targetStub(v, { args: receiver, results: enhanced })
    : v;
}

/**
 * What a JS RPC caller gets for what its callee threw, in the callee's mode
 * (error-serialization.ts's thrownAcrossRpc): `durableObjectId` for a Durable Object's.
 */
export function crossedError(
  e: unknown,
  enhanced = false,
  extra?: ThrownAcrossRpcOptions,
): unknown {
  return thrownAcrossRpc(e, enhanced, (x) => cross(x, undefined, undefined, enhanced), extra);
}

/**
 * A stub over an asynchronously obtained target: `fetch` and JS-RPC methods, arguments
 * and results crossing as between isolates. A method's result is an RpcPromise over what
 * `call` returns.
 */
export function asyncStub(
  call: (method: string, args: unknown[]) => unknown,
  fetch: (req: Request) => Promise<Response>,
  service = false,
  redirects?: RedirectPolicy,
  modes?: boolean | ErrorModes,
): Record<string, any> {
  const { args: argsMode, results: resultsMode } = errorModes(modes);
  const stub: Record<string, any> = new Proxy(
    {},
    {
      getPrototypeOf: () => stubPrototype,
      get(_t, prop) {
        if (prop === STUB) return true;
        if (prop === SERVICE_STUB) return service;
        // Its `fetch` under another caller's flags (loaded code's, statewalker/cellb.dev#609).
        if (prop === FETCH_UNDER)
          return ((policy) => (input, init) =>
            fetchThrough(input, init, fetch, policy)) as FetchUnder;
        if (prop === "then" || typeof prop === "symbol") return undefined;
        // workerd's `stub.dup()`: in one realm, a stub holds nothing to release, so it is itself.
        if (prop === "dup") return () => stub;
        if (prop === "fetch")
          // workerd's Request (statewalker/cellb.dev#530): headers of any text, and the
          // `Upgrade`, `Sec-WebSocket-*` and `Cookie` a browser drops from the copy carried over,
          // so a WebSocket reaches a facet (partyserver forwards its upgrade request as it is).
          // The answer is the caller's, as workerd's Fetcher gives it (statewalker/cellb.dev#274),
          // and a redirect is followed as the request asks, under the caller's compatibility
          // flags (`redirects`, statewalker/cellb.dev#532).
          return (input: RequestInfo | URL, init?: RequestInit) =>
            fetchThrough(input, init, fetch, redirects);
        const method = (...args: unknown[]) =>
          rpcCall(
            () => call(String(prop), cross(args, undefined, undefined, argsMode, resultsMode)),
            (v) => cross(v, undefined, undefined, resultsMode, argsMode),
          );
        Object.defineProperty(method, RPC_PROPERTY, { value: true });
        return method;
      },
    },
  );
  return stub;
}

/**
 * Answered `true` by an entrypoint whose methods take the caller's arguments as they are, then
 * `env` and `ctx` (an isolate's facade of a loaded Worker's export: the isolate's own stub checks
 * the call as workerd does).
 */
export const FORWARDS_CALLS = Symbol.for("cellb.forwards-calls");

/** What an entrypoint never answers over RPC (workerd's EntrypointJsRpcTarget::isReservedName). */
const RESERVED = new Set([
  "fetch",
  "connect",
  "alarm",
  "webSocketMessage",
  "webSocketClose",
  "webSocketError",
  "dup",
  "constructor",
]);

const notImplemented = (method: string) =>
  new TypeError(`The RPC receiver does not implement the method "${method}".`);

/**
 * The method an RPC call names, looked up as workerd's JsRpcTarget does: never a reserved name; on
 * a class's instance, a method of its class (not an own property, not one of `Object`'s); on a
 * plain object, an own property.
 */
function rpcMethod(instance: any, method: string, plain: boolean): (...a: unknown[]) => unknown {
  if (RESERVED.has(method))
    throw new TypeError(`'${method}' is a reserved method and cannot be called over RPC.`);
  if (plain ? !Object.hasOwn(instance, method) : Object.hasOwn(instance, method))
    throw notImplemented(method);
  const fn = instance[method];
  if (!plain && fn === (Object.prototype as Record<string, unknown>)[method])
    throw notImplemented(method);
  if (typeof fn !== "function") throw new TypeError(`"${method}" is not a function.`);
  return fn;
}

/**
 * The arguments a plain object's method is called with over RPC, as workerd's
 * `invokeFnInsertingEnvCtx`: the caller's one argument, then `env` and `ctx`. A function declaring
 * more than three parameters, or a call with other than one argument, is refused.
 */
function handlerArgs(fn: Function, method: string, args: unknown[], env: unknown, ctx: object) {
  const arity = Math.trunc(Number(fn.length)) || 0;
  if (!(arity >= 0 && arity < 256))
    throw new TypeError(`RPC function has unreasonable length attribute: ${arity}`);
  if (Math.max(arity, 3) !== 3)
    throw new TypeError(
      `Cannot call handler function "${method}" over RPC because it has the wrong number of arguments. A simple function handler can only be called over RPC if it has exactly the arguments (arg, env, ctx), where only the first argument comes from the client. To support multi-argument RPC functions, use class-based syntax (extending WorkerEntrypoint) instead.`,
    );
  if (args.length !== 1)
    throw new TypeError(
      `Attempted to call RPC function "${method}" with the wrong number of arguments. When calling a top-level handler function that is not declared as part of a class, you must always send exactly one argument. In order to support variable numbers of arguments, the server must use class-based syntax (extending WorkerEntrypoint) instead.`,
    );
  return [args[0], env, ctx];
}

/**
 * A stub of a WorkerEntrypoint (or a default export object): a fresh instance per call,
 * as workerd creates one per request; `ctx.props` carries copied startup properties. Methods
 * of a plain object receive `(arg, env, ctx)`, as its `fetch` receives `(request, env, ctx)`.
 * Calls are checked as workerd checks them, and the request a `fetch` handler gets has immutable
 * headers, as an incoming request's, and a signal of its own by the entrypoint's Worker's flags
 * (`requestSignal`, `calledRequest`): workerd gives every request an entrypoint receives one. Its
 * `fetch` follows redirects under `redirects`, the caller's compatibility flags. `modes`: the
 * error serialization of the caller (the arguments) and of the entrypoint's Worker (its results
 * and what it throws).
 */
export function entrypointStub(
  target: unknown,
  env: unknown,
  props: unknown,
  exports?: unknown,
  redirects?: RedirectPolicy,
  modes?: boolean | ErrorModes,
  requestSignal?: RequestSignalFlags,
  scope: EntrypointScope = (fn) => fn(),
): Record<string, any> {
  const { results: thrownMode } = errorModes(modes);
  const ctxOf = () =>
    asExecutionContext({
      props: cross(props ?? {}),
      exports,
      waitUntil() {},
      passThroughOnException() {},
    });
  const make = () => {
    if (typeof target === "function")
      return new (target as new (c: unknown, e: unknown) => any)(ctxOf(), env);
    return target as any;
  };
  const forwards = (target as Record<symbol, unknown> | null)?.[FORWARDS_CALLS] === true;
  // What fails in the callee crosses as workerd tunnels it back (crossedError): what its code or
  // its constructor throws, and the refusals of a call workerd checks (rpcMethod, handlerArgs),
  // which workerd raises in the callee too.
  const crossing = (e: unknown): never => {
    throw crossedError(e, thrownMode);
  };
  // Each call and fetch runs in `scope`: a request of the callee's own, not its caller's.
  return asyncStub(
    (method, args) =>
      scope(() => {
        // An RpcPromise the method returns stays one: calls on it are still pipelined.
        let r: unknown;
        try {
          const instance = make();
          if (forwards) r = instance[method](...args, env, ctxOf());
          else {
            const plain = typeof target !== "function";
            const fn = rpcMethod(instance, method, plain);
            r = Reflect.apply(
              fn,
              instance,
              plain ? handlerArgs(fn, method, args, env, ctxOf()) : args,
            );
          }
        } catch (e) {
          crossing(e);
        }
        if ((r as Record<symbol, unknown> | null)?.[RPC_PROMISE])
          return rpcPromise(Promise.resolve(r).catch(crossing), (path, a) => pipeTo(r, path, a));
        return r instanceof Promise ? r.catch(crossing) : r;
      }),
    (req) =>
      scope(async () => {
        try {
          const instance = make();
          if (typeof instance?.fetch !== "function")
            throw new Error("Handler does not export a fetch() function.");
          // A facade of another realm's entrypoint gives the request there (isolate/host.ts).
          if (forwards) return await instance.fetch(req, env, ctxOf());
          const received = receivedRequest(calledRequest(req, requestSignal));
          return await (typeof target === "function"
            ? instance.fetch(received)
            : instance.fetch(received, env, ctxOf()));
        } catch (e) {
          return crossing(e);
        }
      }),
    true,
    redirects,
    modes,
  );
}

/** An event handler of a Worker's default export: `fetch(request, env, ctx)` and the like. */
export type DefaultHandler = (arg: unknown, env: unknown, ctx: object) => unknown;

/**
 * The default export's handler for one event (`fetch`, `scheduled`, `queue`), or `undefined`.
 * An object's method is called with `(arg, env, ctx)`. A class (`export default class extends
 * WorkerEntrypoint`) gets a fresh instance per event, built with `(ctx, env)` (`ctx.props` empty),
 * and its method is called with the event's argument alone, as on workerd.
 */
export function defaultHandler(def: unknown, name: string): DefaultHandler | undefined {
  if (typeof def === "function") {
    if (typeof def.prototype?.[name] !== "function") return undefined;
    const Entry = def as new (ctx: object, env: unknown) => Record<string, (a: unknown) => unknown>;
    return (arg, env, ctx) =>
      new Entry(
        asExecutionContext({ ...ctx, props: (ctx as { props?: unknown }).props ?? {} }),
        env,
      )[name](arg);
  }
  const method = (def as Record<string, unknown> | null | undefined)?.[name];
  if (typeof method !== "function") return undefined;
  return (arg, env, ctx) => method.call(def, arg, env, ctx);
}

// The module each `ctx.exports` is of: a Worker may have several (its global scope's, and one for
// each runtime of its isolate), and they are the same Worker's.
const exportedModules = new WeakMap<object, object>();
/** Whether two `ctx.exports` are of one Worker's module. */
export const sameModule = (a: object, b: object): boolean =>
  a === b || (exportedModules.has(a) && exportedModules.get(a) === exportedModules.get(b));

/** `stub`, storable as the export `ref` names. */
export const exportStub = (stub: Record<string, any>, ref: ExportRef): Record<string, any> =>
  new Proxy(stub, { get: (t, prop) => (prop === EXPORT ? ref : t[prop as string]) });

/** workerd's refusal of `ctx.exports.<Entrypoint>` passed on without `({ props })`. */
const LOOPBACK =
  'Could not serialize object of type "LoopbackServiceStub". This type does not support serialization.';

/**
 * `ctx.exports`: loopback handles of a Worker's exports. An entrypoint's (the default export or a
 * named one, a WorkerEntrypoint class or an object with methods) is a stub
 * (`ctx.exports.Greeter.greet()`, `ctx.exports.default.fetch()`), and called with `{ props }`
 * gives one with props; a Durable Object class's is a facet class handle, also callable with
 * `{ props }`. A WorkflowEntrypoint class is there only when a Workflow is declared of it, as that
 * Workflow's binding (`workflows`, by class name: an object of its own, not `env`'s). In workerd's
 * order (server/bindings.rs's loopback_globals): the default entrypoint, the objects, the
 * WorkerEntrypoint classes, the Workflows, then the other classes, each group in the module
 * namespace's order (names sorted). An entrypoint's `fetch` follows redirects under the Worker's
 * compatibility flags (`redirects`), the request it receives has the signal the Worker's flags
 * make (`requestSignal`), and its errors cross in the Worker's mode (`modes`). Each call through
 * an entrypoint runs in `scope`, a request of its own (workerd's).
 */
export function ctxExports(
  worker: Record<string, unknown>,
  env: unknown,
  workflows: Record<string, unknown> = {},
  redirects?: RedirectPolicy,
  modes?: boolean | ErrorModes,
  requestSignal?: RequestSignalFlags,
  scope?: EntrypointScope,
): Record<string, unknown> {
  const exports: Record<string, unknown> = {};
  exportedModules.set(exports, worker);
  const entrypoint = (name: string, value: unknown) => {
    const withProps = (o: { props?: unknown } = {}) => {
      const stub = entrypointStub(
        value,
        env,
        o.props,
        exports,
        redirects,
        modes,
        requestSignal,
        scope,
      );
      return exportStub(stub, { name, props: o.props, of: exports });
    };
    const stub = withProps();
    exports[name] = new Proxy(withProps, {
      get: (_t, prop) => (prop === REFUSE ? LOOPBACK : stub[prop as string]),
    });
  };
  const actorClass = (name: string, value: unknown) => {
    const handle = (o: { props?: unknown } = {}) =>
      Object.assign(
        classHandle(async () => ({
          cls: value as DurableObjectClass,
          env,
          props: o.props,
          worker: classWorkers.get(exports),
        })),
        { [EXPORT]: { name, props: o.props, cls: true, of: exports } satisfies ExportRef },
      );
    exports[name] = Object.assign(
      handle,
      classHandle(async () => ({
        cls: value as DurableObjectClass,
        env,
        worker: classWorkers.get(exports),
      })),
    );
  };
  const named = Object.entries(worker).filter(
    ([name, value]) =>
      name !== "default" && !!value && (typeof value === "function" || typeof value === "object"),
  );
  // A default export that is a Durable Object class (or another function) is no entrypoint.
  const main = worker.default;
  if (main && (typeof main === "object" || isWorkerEntrypoint(main))) entrypoint("default", main);
  for (const [name, value] of named) if (typeof value === "object") entrypoint(name, value);
  for (const [name, value] of named) if (isWorkerEntrypoint(value)) entrypoint(name, value);
  for (const [name, value] of named)
    if (isWorkflowEntrypoint(value) && Object.hasOwn(workflows, name))
      exports[name] = workflows[name];
  for (const [name, value] of named)
    if (typeof value === "function" && !isWorkerEntrypoint(value) && !isWorkflowEntrypoint(value))
      actorClass(name, value);
  return exports;
}
