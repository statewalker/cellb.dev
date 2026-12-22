/**
 * The `cloudflare:workers` module for Worker code run by cellb (mapped by the
 * bundler / webrun-modules). Exposes the classes Workers code imports.
 */
import {
  brandWorkflowEntrypoint,
  isExecutionContext,
  workersBaseClass,
} from "../core/durable-object.js";

export { DurableObject, WorkerEntrypoint } from "../core/durable-object.js";

/** The type of `WorkflowEntrypoint`: the constructor is `workersBaseClass`'s. */
declare class WorkflowEntrypointClass<Env = unknown> {
  protected ctx: unknown;
  protected env: Env;
  constructor(ctx: unknown, env: Env);
}

/**
 * Base class of Workflows (`class X extends WorkflowEntrypoint { run(event, step) }`). As
 * workerd's, it takes an ExecutionContext (a handler's or an entrypoint's `ctx`) and an object
 * (functions included), and refuses anything else with JSG's TypeError.
 */
export const WorkflowEntrypoint = workersBaseClass(
  "WorkflowEntrypoint",
  "WorkflowEntrypoint",
  "ExecutionContext",
  isExecutionContext,
) as unknown as typeof WorkflowEntrypointClass;
export type WorkflowEntrypoint<Env = unknown> = WorkflowEntrypointClass<Env>;
// `ctx.exports` holds a Workflow class only as the Workflow declared of it (core/handles.ts).
brandWorkflowEntrypoint(WorkflowEntrypoint);

export { RpcTarget } from "../core/durable-object.js";

/** Where an isolate's runtime installs what `abortIsolate` does there (src/isolate/isolate.ts). */
export const ABORT_ISOLATE = Symbol.for("cellb.abort-isolate");

/**
 * workerd's `abortIsolate(reason)`: ends the isolate the calling code runs in, and never returns.
 * In a loaded Worker's isolate, the host terminates it: calls in flight reject, and the next
 * `get()` of its id loads the code again. Elsewhere (a project's own realm, a loaded Worker in
 * the project's realm) there is no isolate of its own to end, so the call only throws.
 */
export function abortIsolate(reason?: unknown): never {
  const abort = (globalThis as Record<symbol, ((r: unknown) => never) | undefined>)[ABORT_ISOLATE];
  if (abort) return abort(reason);
  throw new Error(
    `abortIsolate(${String(reason ?? "")}): this code runs in no isolate of its own (cellb runs only loaded Workers in isolates)`,
  );
}

/**
 * The key of a class's `[restore](params)` method, which `ctx.restore(params)` calls to make a
 * persistent stub (workerd's `allow_irrevocable_stub_storage`; core/persistent-stub.ts).
 */
export { RESTORE as restore } from "../core/persistent-stub.js";
/**
 * workerd's stub classes: `instanceof` answers for cellb's stubs as workerd's do for its own.
 * capnweb reads them from this module to recognise the runtime's stubs and pass them through a
 * session (statewalker/cellb.dev#385).
 */
export { RpcPromise, RpcProperty, RpcStub, ServiceStub } from "../core/rpc-stub.js";

/**
 * workerd's tracing `Span`, as one that records nothing: cellb has no tracing backend. Its
 * methods chain as workerd's do; `isTraced` is false and the context is all zeros.
 */
export class Span {
  get isTraced(): boolean {
    return false;
  }
  spanContext(): { traceId: string; spanId: string; traceFlags: number } {
    return { traceId: "0".repeat(32), spanId: "0".repeat(16), traceFlags: 0 };
  }
  setAttribute(_key: string, _value: unknown): this {
    return this;
  }
  setAttributes(_attributes: Record<string, unknown>): this {
    return this;
  }
  recordException(_exception: unknown): void {}
  updateName(_name: string): this {
    return this;
  }
  setStatus(_status: { code: string; message?: string }): this {
    return this;
  }
  addLink(_link: unknown): this {
    return this;
  }
  addLinks(_links: readonly unknown[]): this {
    return this;
  }
  end(): void {}
}

/**
 * workerd's `tracing` (user spans in Workers traces). Spans record nothing; each callback runs
 * with the arguments given and its result is returned, as on workerd.
 */
export const tracing = {
  Span,
  enterSpan<T, A extends unknown[]>(
    _name: string,
    fn: (span: Span, ...args: A) => T,
    ...args: A
  ): T {
    return fn(new Span(), ...args);
  },
  startActiveSpan<T, A extends unknown[]>(
    _name: string,
    fn: (span: Span, ...args: A) => T,
    ...args: A
  ): T {
    return fn(new Span(), ...args);
  },
  startSpan(_name: string): Span {
    return new Span();
  },
  getActiveSpan(): Span | undefined {
    return undefined;
  },
  withActiveSpan<T, A extends unknown[]>(_span: Span, fn: (...args: A) => T, ...args: A): T {
    return fn(...args);
  },
};
