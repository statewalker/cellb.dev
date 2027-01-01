import type { AccessContext } from "./access.js";
import { type DurableObjectState, isDurableObjectState } from "./state.js";

export { DURABLE_OBJECT_STATE, isDurableObjectState } from "./state.js";

/**
 * JSG's TypeErrors for the base classes' constructors (workerd's api/workers-module.c++), which
 * name each class by its C++ name: `DurableObject` is `DurableObjectBase`.
 */
const failedToConstruct = (cls: string, message: string): TypeError =>
  new TypeError(`Failed to construct '${cls}': ${message}`);

/** An object or a function: what JSG takes as `jsg::JsObject`. */
const isObject = (v: unknown): boolean =>
  (typeof v === "object" && v !== null) || typeof v === "function";

/**
 * The constructor of a `cloudflare:workers` base class, as JSG makes it: called without `new`
 * it throws before it looks at its arguments; then `ctx` must pass `ctxIs` (else "parameter 1
 * is not of type `ctxType`") and `env` must be an object or a function; further arguments are
 * ignored. `ctx` and then `env` are set as by assignment. A plain function rather than a class,
 * so that a call without `new` gets JSG's message (a class's is V8's own).
 */
export function workersBaseClass(
  name: string,
  cppName: string,
  ctxType: string,
  ctxIs: (ctx: unknown) => boolean,
): new (
  ctx: unknown,
  env: unknown,
) => object {
  const ctor = {
    [name]: function (this: Record<string, unknown>, ...args: unknown[]) {
      if (!new.target)
        throw failedToConstruct(
          cppName,
          "Please use the 'new' operator, this object constructor cannot be called as a function.",
        );
      const [ctx, env] = args;
      if (!ctxIs(ctx))
        throw failedToConstruct(cppName, `constructor parameter 1 is not of type '${ctxType}'.`);
      if (!isObject(env))
        throw failedToConstruct(cppName, "constructor parameter 2 is not of type 'Object'.");
      this.ctx = ctx;
      this.env = env;
    },
  }[name] as unknown as new (
    ctx: unknown,
    env: unknown,
  ) => object;
  // JSG's constructors have length 0 (2 only under spec_compliant_property_attributes).
  Object.defineProperty(ctor, "length", { value: 0 });
  return ctor;
}

/** The type of `DurableObject`: the constructor is `workersBaseClass`'s. */
declare class DurableObjectClass<Env = unknown> {
  protected ctx: DurableObjectState;
  protected env: Env;
  constructor(ctx: DurableObjectState, env: Env);
}

/**
 * Stand-in for `import { DurableObject } from "cloudflare:workers"` (mapped via webrun-modules
 * ~deps/): its `ctx` must be a DurableObjectState.
 */
export const DurableObject = workersBaseClass(
  "DurableObject",
  "DurableObjectBase",
  "DurableObjectState",
  isDurableObjectState,
) as unknown as typeof DurableObjectClass;
export type DurableObject<Env = unknown> = DurableObjectClass<Env>;

/** Brands WorkerEntrypoint subclasses across copies of this module (a loaded Worker bundles its own). */
const ENTRYPOINT = Symbol.for("cellb.WorkerEntrypoint");

export const isWorkerEntrypoint = (v: unknown): boolean =>
  typeof v === "function" && (v as unknown as Record<symbol, unknown>)[ENTRYPOINT] === true;

/** Brands WorkflowEntrypoint subclasses across copies of this module (a loaded Worker bundles its own). */
const WORKFLOW = Symbol.for("cellb.WorkflowEntrypoint");

export const isWorkflowEntrypoint = (v: unknown): boolean =>
  typeof v === "function" && (v as unknown as Record<symbol, unknown>)[WORKFLOW] === true;

/** Brands `cls` (`cloudflare:workers`'s `WorkflowEntrypoint`) and its subclasses as Workflows. */
export function brandWorkflowEntrypoint(cls: object): void {
  Object.defineProperty(cls, WORKFLOW, { value: true });
}

/** The type of `WorkerEntrypoint`: the constructor is `workersBaseClass`'s. */
declare class WorkerEntrypointClass<Env = unknown> {
  protected ctx: ExecutionContext;
  protected env: Env;
  constructor(ctx: ExecutionContext, env: Env);
}

/** `WorkerEntrypoint`: as workerd's, its `ctx` may be any object. */
export const WorkerEntrypoint = workersBaseClass(
  "WorkerEntrypoint",
  "WorkerEntrypoint",
  "Object",
  isObject,
) as unknown as typeof WorkerEntrypointClass;
export type WorkerEntrypoint<Env = unknown> = WorkerEntrypointClass<Env>;
Object.defineProperty(WorkerEntrypoint, ENTRYPOINT, { value: true });

export interface ExecutionContext {
  waitUntil(p: Promise<unknown>): void;
  passThroughOnException(): void;
  /** Who Cloudflare Access signed in, for a request the host checked (`access`, core/access.ts). */
  readonly access?: AccessContext;
}

/**
 * Brands the `ctx` objects the runtime makes for handlers and entrypoints as ExecutionContexts,
 * across copies of this module and realms (a loaded Worker bundles its own): workerd's
 * `WorkflowEntrypoint` takes only an ExecutionContext.
 */
const EXECUTION_CONTEXT = Symbol.for("cellb.ExecutionContext");

/** Marks `ctx` as an ExecutionContext (non-enumerable: a spread copy is not one). */
export function asExecutionContext<T extends object>(ctx: T): T {
  Object.defineProperty(ctx, EXECUTION_CONTEXT, { value: true });
  return ctx;
}

export const isExecutionContext = (v: unknown): boolean =>
  !!v && typeof v === "object" && (v as Record<symbol, unknown>)[EXECUTION_CONTEXT] === true;

/** Brands RpcTarget instances across copies of this module (a loaded Worker bundles its own). */
const RPC_TARGET = Symbol.for("cellb.RpcTarget");

export const isRpcTarget = (v: unknown): boolean =>
  !!v && typeof v === "object" && (v as Record<symbol, unknown>)[RPC_TARGET] === true;

/** Marker base class for JS-RPC targets returned by reference (`cloudflare:workers`). */
export class RpcTarget {
  get [RPC_TARGET]() {
    return true;
  }
}
