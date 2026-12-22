/**
 * workerd's RPC globals (statewalker/cellb.dev#282), as its js-rpc-test.js uses them:
 *
 * - `new RpcStub(target)`: a stub over an `RpcTarget`, a plain object, a function or a Proxy
 *   of one. A method call returns an RpcPromise; arguments and results cross as they do between
 *   objects (copies, with functions, RpcTargets and stubs by reference). `dup()` gives another
 *   handle on the same target; `[Symbol.dispose]()` releases a handle, after which its calls reject
 *   ("RPC stub used after being disposed."), and the target's own `[Symbol.dispose]` runs once the
 *   last handle is released.
 * - `RpcPromise`, `RpcProperty`, `ServiceStub`: `instanceof` answers for cellb's own values (what a
 *   stub call returns, a stub's method, a service binding).
 *
 * Not (yet) as workerd: within one realm, passing an RpcStub in a call does not move its
 * ownership (the sender's handle stays usable); to a loaded Worker's isolate it does.
 */
import { RpcTarget } from "./durable-object.js";
import {
  cross,
  crossedError,
  type ErrorModes,
  getStubPrototype,
  pipeTo,
  RPC_PROMISE,
  RPC_PROPERTY,
  rpcCall,
  rpcPromise,
  SERVICE_STUB,
  STUB,
  STUB_OF,
  setStubPrototype,
  setTargetStub,
} from "./handles.js";
import { currentIoContext, type IoContext } from "./io-context.js";
import { currentStorage, type DurableObjectStorage, objectIdOf, runAsObject } from "./storage.js";

const disposedError = () => new Error("RPC stub used after being disposed.");
const NO_MODES: ErrorModes = { args: false, results: false };
const LOCAL = Symbol("cellb.local-rpc-stub");

interface Holder {
  target: any;
  refs: number;
  /** Set when `cross` made the stub: what it stands for, for refusals (handles.ts STUB_OF). */
  of?: string;
  /**
   * The target is another RPC system's stub (capnweb's): `dup()` on this stub takes a dup of it,
   * which the new handle owns. `owns: false` marks the caller's copy, which the caller disposes.
   */
  foreign?: boolean;
  owns?: boolean;
  /**
   * The Durable Object (its storage) whose event made the stub: on workerd a call on it re-enters
   * that I/O context, so the target reads its own object's cursors whoever calls it.
   */
  home?: DurableObjectStorage;
  /**
   * Made outside every object: the I/O context of the request that made it (a stateless one),
   * which a call on it re-enters as workerd's (statewalker/cellb.dev#597).
   */
  request?: IoContext;
  /**
   * The `enhanced_error_serialization` of the stub's two ends (handles.ts ErrorModes): `args`
   * the holder's, which calls it, `results` the target's Worker's, which answers.
   */
  modes?: ErrorModes;
  /** The id of the Durable Object that sent the target, when the host knows it (else `home`'s). */
  objectId?: string;
}

function release(holder: Holder): void {
  if (--holder.refs > 0 || holder.owns === false) return;
  const dispose = holder.target?.[Symbol.dispose];
  if (typeof dispose === "function") Promise.resolve().then(() => dispose.call(holder.target));
}

function localStub(holder: Holder): any {
  let disposed = false;
  const live = () => {
    if (disposed) throw disposedError();
  };
  // A result crosses from the target's object: what it passes by reference belongs there.
  const { args: argsMode, results: resultsMode } = holder.modes ?? NO_MODES;
  const crossHome = (v: unknown) =>
    runAsObject(
      holder.home,
      () => cross(v, undefined, undefined, resultsMode, argsMode),
      holder.request,
    );
  // What the target throws reaches the caller as workerd tunnels it (worker-rpc.c++): in the
  // target's Worker's mode, marked `remote`, with the id of the Durable Object that sent the
  // target in either mode. A stub made without modes (`new RpcStub(target)`: cellb does not know
  // the Worker's) passes it as it is.
  const tunnel = holder.modes
    ? (e: unknown): never => {
        const id = holder.objectId ?? objectIdOf(holder.home);
        throw crossedError(
          e,
          resultsMode,
          id === undefined ? undefined : { durableObjectId: id, inEveryMode: true },
        );
      }
    : undefined;
  /** Runs a call in the target's object; what it throws, tunneled. */
  const answered = (fn: () => unknown): unknown => {
    if (!tunnel) return runAsObject(holder.home, fn, holder.request);
    let r: unknown;
    try {
      r = runAsObject(holder.home, fn, holder.request);
    } catch (e) {
      tunnel(e);
    }
    if ((r as Record<symbol, unknown> | null)?.[RPC_PROMISE])
      return rpcPromise(Promise.resolve(r).catch(tunnel), (path, a) => pipeTo(r, path, a));
    return typeof (r as { then?: unknown } | null)?.then === "function"
      ? Promise.resolve(r).catch(tunnel)
      : r;
  };
  // A property path from the target (`stub.a.b`), pipelined as on workerd: awaiting it reads
  // the value at the path, calling it calls the last name on the object before it.
  const property = (path: string[]): any => {
    const at = (n: number) => {
      live();
      return path.slice(0, n).reduce((o, k) => o?.[k], holder.target);
    };
    const read = () => at(path.length);
    const method = (...args: unknown[]) =>
      rpcCall(() => {
        live();
        const crossed = cross(args, undefined, undefined, argsMode, resultsMode);
        return answered(() => {
          const receiver = at(path.length - 1);
          const v = receiver?.[path[path.length - 1]];
          if (typeof v !== "function")
            throw new TypeError(
              `The RPC receiver does not implement the method "${path.join(".")}".`,
            );
          // not v.apply: a remote method reads `apply` as a property
          return Reflect.apply(v, receiver, crossed);
        });
      }, crossHome);
    return new Proxy(method, {
      get(t, prop) {
        if (prop === RPC_PROPERTY) return true;
        // Awaiting a property reads it (stub.ownProperty).
        if (prop === "then" || prop === "catch" || prop === "finally") {
          const value = rpcCall(read, crossHome);
          return value[prop].bind(value);
        }
        if (typeof prop === "symbol") return Reflect.get(t, prop);
        return property([...path, prop]);
      },
    });
  };
  const callable = typeof holder.target === "function";
  // A plain function's stub stays a function (capnweb passes it as a callback). Any other stub,
  // a callable RpcTarget's included (capnweb's own stubs are), has workerd's RpcStub.prototype,
  // as on workerd: capnweb passes it on as a stub, and Cloudflare OS tells it from a capnweb stub.
  const plainFunction = callable && !(holder.target instanceof RpcTarget);
  const stub: any = new Proxy(callable ? () => {} : {}, {
    getPrototypeOf: (t) => (plainFunction ? Object.getPrototypeOf(t) : getStubPrototype()),
    apply: (_t, _this, args) =>
      rpcCall(() => {
        live();
        const crossed = cross(args, undefined, undefined, argsMode, resultsMode);
        return answered(() => holder.target(...crossed));
      }, crossHome),
    get(_t, prop) {
      if (prop === STUB || prop === LOCAL) return true;
      if (prop === STUB_OF) return holder.of;
      if (prop === Symbol.dispose)
        return () => {
          if (disposed) return;
          disposed = true;
          release(holder);
        };
      if (prop === "dup")
        return () => {
          live();
          // Another RPC system's stub: a dup of it of its own, disposed with this handle's last
          // copy (as workerd does since rpc_params_dup_stubs), so the caller may dispose its own.
          if (holder.foreign) {
            const own = holder.target.dup();
            if (own && (typeof own === "object" || typeof own === "function"))
              return localStub({ ...holder, target: own, refs: 1, owns: true });
          }
          holder.refs++;
          return localStub(holder);
        };
      if (prop === "then" || typeof prop === "symbol") return undefined;
      return property([String(prop)]);
    },
  });
  return stub;
}

/** workerd's `RpcStub`: `new RpcStub(target)`, and `instanceof` for any of cellb's stubs. */
// A function or an RpcTarget crossing a call in one realm becomes a stub over it, as on workerd.
/** Where a stub made now lives: the object whose event makes it, else the request's I/O context. */
function madeIn(): Pick<Holder, "home" | "request"> {
  const home = currentStorage();
  return home ? { home } : { request: currentIoContext() };
}

setTargetStub((target, modes) => {
  const of =
    typeof target === "function" && !(target instanceof RpcTarget) ? "a function" : "an RpcTarget";
  return localStub({
    target,
    refs: 1,
    of,
    ...madeIn(),
    modes,
    ...(isForeignStub(target) && { foreign: true, owns: false }),
  });
});

/**
 * A stub over `target` whose ends serialize errors in `modes` (handles.ts ErrorModes), sent by
 * the Durable Object `objectId` if given, for a host that knows both Workers
 * (bindings/workflows.ts: an engine's `step`, which the Workflow holds).
 */
export function stubWithModes(target: object, modes: ErrorModes, objectId?: string): unknown {
  return localStub({
    target,
    refs: 1,
    of: "an RpcTarget",
    ...madeIn(),
    modes,
    ...(objectId !== undefined && { objectId }),
  });
}

/**
 * Another RPC system's stub, by capnweb's shape: a callable RpcTarget with its own `dup()` and
 * `[Symbol.dispose]`. A user's own RpcTarget with those methods is not one.
 */
function isForeignStub(v: object): boolean {
  const t = v as { dup?: unknown; [Symbol.dispose]?: unknown };
  return (
    typeof v === "function" &&
    v instanceof RpcTarget &&
    typeof t.dup === "function" &&
    typeof t[Symbol.dispose] === "function"
  );
}

export class RpcStub {
  constructor(target: unknown) {
    if (target === null || (typeof target !== "object" && typeof target !== "function"))
      throw new TypeError("RpcStub requires an object or function to wrap.");
    // A stub of a stub is a new handle on the same target.
    const t = target as Record<symbol, unknown>;
    // biome-ignore lint/correctness/noConstructorReturn: `new RpcStub(x)` is the stub proxy, as on workerd
    if (t[LOCAL] === true) return (target as { dup(): RpcStub }).dup();
    // biome-ignore lint/correctness/noConstructorReturn: `new RpcStub(x)` is the stub proxy, as on workerd
    return localStub({ target, refs: 1, ...madeIn() });
  }
  static [Symbol.hasInstance](v: unknown): boolean {
    return (
      v != null &&
      (typeof v === "object" || typeof v === "function") &&
      (v as Record<symbol, unknown>)[STUB] === true
    );
  }
}

setStubPrototype(RpcStub.prototype);

/** workerd's `RpcPromise`: what a stub call returns. */
export class RpcPromise {
  static [Symbol.hasInstance](v: unknown): boolean {
    return v != null && (v as Record<symbol, unknown>)[RPC_PROMISE] === true;
  }
}

/** workerd's `RpcProperty`: a stub's property (a method to call, or a value to await). */
export class RpcProperty {
  static [Symbol.hasInstance](v: unknown): boolean {
    return (
      v != null &&
      (typeof v === "object" || typeof v === "function") &&
      (v as Record<symbol, unknown>)[RPC_PROPERTY] === true
    );
  }
}

/** workerd's `ServiceStub`: a service binding. */
export class ServiceStub {
  static [Symbol.hasInstance](v: unknown): boolean {
    return v != null && (v as Record<symbol, unknown>)[SERVICE_STUB] === true;
  }
}
