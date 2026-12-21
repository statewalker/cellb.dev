/**
 * Persistent stubs (workerd's `allow_irrevocable_stub_storage`, statewalker/cellb.dev#393):
 * `ctx.restore(params)` in a Durable Object with a `[restore](params)` method returns a stub that
 * can be passed over RPC and kept in storage. Calls on it go to the target the object's
 * `[restore](params)` returns. A stub read back from storage calls `[restore](params)` again
 * (once, on its first call), waking the object if it is not running.
 */
import { deserialize, type HostObjects, serialize } from "../v8/serialize.js";
import { isRpcTarget } from "./durable-object.js";
import { cross, EXPORT, getStubPrototype, rpcCall, STUB } from "./handles.js";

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
}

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
 * object. Other stubs and `RpcTarget`s are refused rather than stored as `{}`.
 */
/** The first element of a stored persistent stub (a class name cannot start with NUL). */
const PERSISTENT_TAG = "\u0000restore";

export function storedExports(
  exports: Record<string, unknown>,
  classOf?: (storage: string) => string,
): HostObjects {
  const host: HostObjects = {
    encode(v) {
      const ref = persistentRef(v);
      if (ref) return serialize([PERSISTENT_TAG, ref.name, ref.id, ref.params], host);
      const e = (v as Record<symbol, { name: string; props: unknown } | undefined>)[EXPORT];
      if (e) return serialize([e.name, e.props], host);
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
        const ref = { name: v[1] as string, id: v[2] as string, params: v[3] };
        return persistentStub(() => restoreVia(exports, ref, classOf), ref);
      }
      const [name, props] = v as [string, unknown];
      return (exports[name] as (o: { props: unknown }) => unknown)({ props });
    },
  };
  return host;
}
