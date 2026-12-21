// What the base classes' constructors accept and the errors they throw (JSG's; workerd's
// src/tests/entrypoints/construct.js): called without `new`, a `ctx` of the wrong type, an
// `env` that is no object. WorkerEntrypoint and WorkflowEntrypoint are checked with the
// request's ExecutionContext, DurableObject inside a Durable Object with its DurableObjectState.
import { DurableObject, WorkerEntrypoint, WorkflowEntrypoint } from "cloudflare:workers";

const outcome = (fn) => {
  try {
    const v = fn();
    return v && typeof v === "object" ? "ok" : `returned ${typeof v}`;
  } catch (e) {
    return `${e.constructor === TypeError ? "TypeError" : e.name}: ${e.message}`;
  }
};

function checks(C, ctx) {
  class Sub extends C {
    constructor(a, b) {
      super(a, b);
      this.extra = 1;
    }
  }
  const sub = outcome(() => new Sub(ctx, { A: 1 }));
  const made = new Sub(ctx, { A: 1 });
  return {
    withoutNew: outcome(() => C(ctx, {})),
    withoutNewNoArgs: outcome(() => C()),
    applied: outcome(() => Reflect.apply(C, {}, [ctx, {}])),
    noArgs: outcome(() => new C()),
    undefinedCtx: outcome(() => new C(undefined, {})),
    nullCtx: outcome(() => new C(null, {})),
    numberCtx: outcome(() => new C(1, undefined)),
    noEnv: outcome(() => new C(ctx)),
    nullEnv: outcome(() => new C(ctx, null)),
    numberEnv: outcome(() => new C(ctx, 1)),
    stringEnv: outcome(() => new C(ctx, "env")),
    functionEnv: outcome(() => new C(ctx, () => {})),
    extraArgs: outcome(() => new C(ctx, {}, 3, 4)),
    plainCtx: outcome(() => new C({}, {})),
    nullProtoCtx: outcome(() => new C({ __proto__: null }, {})),
    functionCtx: outcome(() => new C(() => {}, {})),
    inheritedCtx: outcome(() => new C(Object.create(ctx), {})),
    spreadCtx: outcome(() => new C({ ...ctx }, {})),
    sub,
    subFields: [made instanceof Sub, made instanceof C, made.extra, made.env.A, made.ctx === ctx],
    subNoArgs: outcome(() => new Sub()),
  };
}

export class Checks extends DurableObject {
  fetch() {
    return Response.json({
      DurableObject: checks(DurableObject, this.ctx),
      // A DurableObjectState is not an ExecutionContext, nor the reverse.
      workflowWithState: outcome(() => new WorkflowEntrypoint(this.ctx, {})),
      entrypointWithState: outcome(() => new WorkerEntrypoint(this.ctx, {})),
    });
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/stateless")
      return Response.json({
        WorkerEntrypoint: checks(WorkerEntrypoint, ctx),
        WorkflowEntrypoint: checks(WorkflowEntrypoint, ctx),
        durableObjectWithContext: outcome(() => new DurableObject(ctx, {})),
      });
    if (url.pathname === "/durable-object") return env.CHECKS.getByName("x").fetch(request);
    return new Response("not found", { status: 404 });
  },
};
