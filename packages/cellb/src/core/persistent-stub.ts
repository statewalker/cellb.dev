/**
 * Persistent stubs (workerd's `allow_irrevocable_stub_storage`, statewalker/cellb.dev#393):
 * `ctx.restore(params)` in a Durable Object with a `[restore](params)` method returns a stub that
 * can be passed over RPC and kept in storage. Calls on it go to the target the object's
 * `[restore](params)` returns. A stub read back from storage calls `[restore](params)` again
 * (once, on its first call), waking the object if it is not running.
 */
import { deserialize, type HostObjects, serialize } from "../v8/serialize.js";
import { isRpcTarget } from "./durable-object.js";
import {
  classHandle,
  cross,
  EXPORT,
  type ExportRef,
  getStubPrototype,
  rpcCall,
  STUB,
  sameModule,
} from "./handles.js";

/** The `restore` symbol of `cloudflare:workers`: the key of a class's `[restore](params)`. */
export const RESTORE: unique symbol = Symbol.for("cloudflare:workers.restore") as never;

/**
 * Runs `fn` on a Durable Object stub's in-process object, through its gates (namespace.ts's
 * `runInDurableObject`, installed by namespace.ts: importing it here is a cycle). `[restore]`
 * is reached only this way, never by a method name a stub's caller could send, as on workerd.
 */
let runInObject: (
  stub: unknown,
  fn: (obj: Record<symbol, unknown>) => unknown,
) => Promise<unknown> = () => Promise.reject(new Error("cellb: namespace.ts is not loaded"));
export function setRunInObject(run: typeof runInObject): void {
  runInObject = run;
}

/** Where a persistent stub can be stored: the object's `ctx.exports` class and id, and its params. */
export const PERSISTENT = Symbol.for("cellb.persistent-stub");

export interface PersistentRef {
  /**
   * The class's storage name: the name its objects were created under, which a class rename
   * keeps (statewalker/cellb.dev#182). Read back, it is mapped to the class's current name.
   */
  name: string;
  /** The object's id, as `id.toString()`. */
  id: string;
  params: unknown;
  /** The Worker whose object it is: its `ctx.exports`, or the name it is reached by. */
  of: ExportRef["of"];
}

/**
 * The Workers a runtime's stored stubs can come from (statewalker/cellb.dev#651): workerd's
 * storage keeps the service a stub belongs to, so one Worker can store another's.
 */
export interface StoredStubOrigins {
  /** The name other Workers reach this one by. */
  readonly self?: string;
  /** A stub of the entrypoint `name` of the Worker `service`, found at each call. */
  stub(service: string, name: string, props: unknown): unknown;
  /** The `ctx.exports` of the Worker `service`, where it runs now; rejects when it is not here. */
  exports(service: string): Promise<Record<string, unknown>>;
}

// Of each runtime, by its `ctx.exports`: the name other Workers reach it by, and its class names.
const workers = new WeakMap<
  object,
  { service: string | undefined; classOf: (storage: string) => string }
>();

/**
 * A persistent stub. `restoreTarget` runs the object's `[restore](params)` and gives the stub of
 * its result; it runs once, on the first call (again if that run failed). `ref` makes the stub
 * storable; without it (a facet, an object of a class with no namespace), storage refuses it.
 */
export function persistentStub(
  restoreTarget: () => Promise<unknown>,
  ref: PersistentRef | undefined,
): unknown {
  let target: Promise<unknown> | undefined;
  const restored = () => {
    target ??= restoreTarget().catch((e) => {
      target = undefined;
      throw e;
    });
    return target;
  };
  const base: Record<symbol, unknown> = { [STUB]: true, [PERSISTENT]: ref };
  const stub: unknown = new Proxy(base, {
    // workerd's RpcStub.prototype, by which capnweb passes the stub on (core/handles.ts).
    getPrototypeOf: () => getStubPrototype(),
    get(t, prop) {
      if (prop === STUB || prop === PERSISTENT) return t[prop];
      // A new handle on the same persistent target; there is nothing to release.
      if (prop === "dup") return () => persistentStub(restoreTarget, ref);
      if (prop === Symbol.dispose) return () => {};
      if (prop === "then" || typeof prop === "symbol") return undefined;
      return (...args: unknown[]) =>
        rpcCall(async () => {
          const t = (await restored()) as Record<string, (...a: unknown[]) => unknown>;
          return t[prop](...args);
        });
    },
  });
  return stub;
}

/**
 * Runs `[restore](params)` on the object `ref` names, through its class's namespace in
 * `ctx.exports` (the object wakes if it is not running). `classOf` maps the stored storage name
 * to the class's current name.
 */
export function restoreVia(
  exports: Record<string, unknown>,
  ref: PersistentRef,
  classOf: (storage: string) => string = (s) => s,
  enhancedErrors = false,
): Promise<unknown> {
  const name = classOf(ref.name);
  const ns = exports[name] as
    | { get?(id: unknown): unknown; idFromString?(s: string): unknown }
    | undefined;
  if (typeof ns?.get !== "function" || typeof ns.idFromString !== "function")
    return Promise.reject(
      new TypeError(
        `ctx.exports.${name} is not a Durable Object namespace: a stored persistent stub cannot reach it`,
      ),
    );
  const stub = ns.get(ns.idFromString(ref.id));
  return Promise.resolve()
    .then(() => runInObject(stub, (obj) => runRestore(obj, ref.params)))
    .then((t) => cross(t, undefined, undefined, enhancedErrors));
}

/** The storable reference of a persistent stub, if `v` is one. */
export function persistentRef(v: unknown): PersistentRef | undefined {
  if (!v || (typeof v !== "object" && typeof v !== "function")) return undefined;
  return (v as Record<symbol, PersistentRef | undefined>)[PERSISTENT];
}

/** Runs `obj[restore](params)`, failing as workerd does when the class has no such method. */
export function runRestore(obj: Record<symbol, unknown>, params: unknown): unknown {
  const fn = obj[RESTORE];
  if (typeof fn !== "function")
    throw new TypeError(
      'This Durable Object class has no [restore](params) method (import { restore } from "cloudflare:workers").',
    );
  return Reflect.apply(fn, obj, [params]);
}

/**
 * Stubs in Durable Object storage (workerd's `allow_irrevocable_stub_storage`), as V8 host
 * objects: a `ctx.exports.X({ props })` stub or class handle is stored as `[name, props]` and
 * read back as `ctx.exports[name]({ props })`. A persistent stub (`ctx.restore(params)`) is
 * stored as its object's class, id and params, and read back as a persistent stub of the same
 * object. Those of another Worker, received through a service binding, are stored with that
 * Worker's name before them, and reach it again through `origins` (statewalker/cellb.dev#651).
 * Other stubs (a service binding itself, as on workerd) and `RpcTarget`s are refused rather than stored as `{}`.
 */
/** The first element of a stored persistent stub (a class name cannot start with NUL). */
const PERSISTENT_TAG = "\u0000restore";
/** The first element of what is another Worker's: then its name, the kind, and the kind's own. */
const SERVICE_TAG = "\u0000service";
type ServiceKind = "entrypoint" | "class" | "restore";

export function storedExports(
  exports: Record<string, unknown>,
  classOf: (storage: string) => string = (s) => s,
  origins?: StoredStubOrigins,
): HostObjects {
  workers.set(exports, { service: origins?.self, classOf });
  /** The name of the Worker `of`, or `undefined` for this one. */
  const serviceOf = (of: ExportRef["of"]): string | undefined => {
    const service = typeof of === "string" ? of : workers.get(of)?.service;
    if (service !== undefined && origins?.self !== undefined) {
      if (service === origins.self) return undefined;
    } else if (typeof of !== "string" && sameModule(of, exports)) return undefined;
    if (service === undefined)
      throw new DOMException(
        "A stub of another Worker that has no service name cannot be stored: nothing could find that Worker again.",
        "DataCloneError",
      );
    return service;
  };
  const foreign = (service: string, kind: ServiceKind, ...rest: unknown[]) =>
    serialize([SERVICE_TAG, service, kind, ...rest], host);
  const exportsOf = (service: string): Promise<Record<string, unknown>> =>
    origins
      ? origins.exports(service)
      : Promise.reject(new Error(`a stored stub → "${service}": this Worker reaches no other`));
  const readForeign = ([service, kind, ...rest]: unknown[]): unknown => {
    const of = service as string;
    if (kind === "restore") {
      const [name, id, params] = rest as [string, string, unknown];
      const ref: PersistentRef = { name, id, params, of };
      return persistentStub(async () => {
        const theirs = await exportsOf(of);
        return restoreVia(theirs, ref, workers.get(theirs)?.classOf);
      }, ref);
    }
    const [name, props] = rest as [string, unknown];
    if (kind === "class")
      return Object.assign(
        classHandle(async () => {
          const cls = (await exportsOf(of))[name];
          if (typeof cls !== "function")
            throw new TypeError(`a stored class handle → "${of}": it exports no class "${name}"`);
          return cls({ props }).resolve();
        }),
        { [EXPORT]: { name, props, cls: true, of } satisfies ExportRef },
      );
    if (!origins) throw new Error(`a stored stub → "${of}": this Worker reaches no other`);
    return origins.stub(of, name, props);
  };
  const host: HostObjects = {
    encode(v) {
      const ref = persistentRef(v);
      if (ref) {
        const service = serviceOf(ref.of);
        return service === undefined
          ? serialize([PERSISTENT_TAG, ref.name, ref.id, ref.params], host)
          : foreign(service, "restore", ref.name, ref.id, ref.params);
      }
      const e = (v as Record<symbol, ExportRef | undefined>)[EXPORT];
      if (e) {
        const service = serviceOf(e.of);
        return service === undefined
          ? serialize([e.name, e.props], host)
          : foreign(service, e.cls ? "class" : "entrypoint", e.name, e.props);
      }
      if ((v as Record<symbol, unknown>)[STUB] === true || isRpcTarget(v))
        throw new DOMException(
          "Only ctx.exports.<name>({ props }) stubs and class handles can be stored.",
          "DataCloneError",
        );
      return undefined;
    },
    decode(bytes) {
      const v = deserialize(bytes, host) as unknown[];
      if (v[0] === PERSISTENT_TAG) {
        const ref = { name: v[1] as string, id: v[2] as string, params: v[3], of: exports };
        return persistentStub(() => restoreVia(exports, ref, classOf), ref);
      }
      if (v[0] === SERVICE_TAG) return readForeign(v.slice(1));
      const [name, props] = v as [string, unknown];
      return (exports[name] as (o: { props: unknown }) => unknown)({ props });
    },
  };
  return host;
}
