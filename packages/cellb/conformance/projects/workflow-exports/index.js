// `ctx.exports` as workerd serve gives it (statewalker/cellb.dev#533): a `WorkflowEntrypoint`
// class is there only when the configuration declares a workflow of it, as that workflow, after
// the `WorkerEntrypoint` classes; the classes of the services the bindings use are never there.
import { DurableObject, ServiceStub, WorkerEntrypoint, WorkflowEntrypoint } from "cloudflare:workers";

export class Flow extends WorkflowEntrypoint {
  async run(event) {
    return event.payload ?? null;
  }
}

/** A Workflow class no workflow is declared of. */
export class Spare extends WorkflowEntrypoint {
  async run() {
    return null;
  }
}

export class Entry extends WorkerEntrypoint {
  hello() {
    return "entry";
  }
}

export class Obj extends DurableObject {
  keys() {
    return Object.keys(this.ctx.exports);
  }
}

export class Unbound extends DurableObject {}

export const helper = {
  hi() {
    return "helper";
  },
};

const settled = async (f) => {
  try {
    return { ok: await f() };
  } catch (e) {
    return `${e?.constructor?.name}: ${e?.message}`;
  }
};

/** The names of the methods along `o`'s prototype chain, below Object.prototype. */
function methods(o) {
  const out = [];
  for (let p = Object.getPrototypeOf(o); p && p !== Object.prototype; p = Object.getPrototypeOf(p))
    out.push(Object.getOwnPropertyNames(p).filter((n) => n !== "constructor"));
  return out;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const ex = ctx.exports;
    if (url.pathname === "/keys")
      return Response.json({
        keys: Object.keys(ex),
        types: Object.fromEntries(Object.keys(ex).map((k) => [k, typeof ex[k]])),
        has: { Flow: "Flow" in ex, Spare: "Spare" in ex, Spare2: ex.Spare === undefined },
        fromObject: await env.OBJ.getByName("x").keys(),
      });
    if (url.pathname === "/flow") {
      const flow = ex.Flow;
      return Response.json({
        same: flow === env.FLOW,
        stable: flow === ex.Flow,
        constructor: flow?.constructor?.name,
        envConstructor: env.FLOW?.constructor?.name,
        sameProto: Object.getPrototypeOf(flow) === Object.getPrototypeOf(env.FLOW),
        methods: methods(flow),
        envMethods: methods(env.FLOW),
        own: Object.keys(flow),
        tag: Object.prototype.toString.call(flow),
        fetch: typeof flow.fetch,
      });
    }
    if (url.pathname === "/tags") {
      // What the wrapped bindings read as: a D1 database and a Workflow are workerd's
      // `WrappedBinding`s (api/wrapped-binding.h), a JSG resource type.
      const of = (b) => [Object.prototype.toString.call(b), b?.constructor?.name];
      // workerd's D1 client keeps its fetcher, session and bookmark in #private fields: a
      // database and its statements have no such own properties.
      const statement = env.DB.prepare("SELECT 1");
      // The other bindings are JSG resource types of their own (api/kv.h, queue.h, r2-bucket.h,
      // actor.h): a Durable Object's stub is a `DurableObject`, a `Fetcher` (`ServiceStub`) below.
      const stub = env.OBJ.getByName("x");
      const id = env.OBJ.idFromName("x");
      return Response.json({
        // The Worker's bindings and vars, and nothing of the runtime's own (the services behind
        // the bindings reach theirs through an env of their own), in workerd serve's order.
        env: Object.keys(env),
        DB: of(env.DB),
        FLOW: of(env.FLOW),
        KV: of(env.KV),
        QUEUE: of(env.QUEUE),
        R2: of(env.R2),
        OBJ: of(env.OBJ),
        stub: of(stub),
        id: of(id),
        own: {
          KV: Object.keys(env.KV),
          QUEUE: Object.keys(env.QUEUE),
          R2: Object.keys(env.R2),
          OBJ: Object.keys(env.OBJ),
          stub: Object.keys(stub),
          id: Object.keys(id),
        },
        stubIsServiceStub: stub instanceof ServiceStub,
        dbOwn: Object.keys(env.DB),
        dbFetcher: "fetcher" in env.DB,
        statementOwn: Object.keys(statement).sort(),
        sessionOwn: Object.keys(env.DB.withSession()),
        session: of(env.DB.withSession()),
        statement: of(statement),
      });
    }
    if (url.pathname === "/use") {
      const flow = ex.Flow;
      return Response.json({
        create: await settled(async () => (await flow.create({ id: "made-by-exports" })).id),
        get: await settled(async () => (await env.FLOW.get("made-by-exports")).id),
        getBack: await settled(async () => (await flow.get("made-by-exports")).id),
        batch: await settled(async () =>
          (await flow.createBatch([{ id: "batch-a" }, { id: "batch-b" }])).map((i) => i.id),
        ),
        missing: await settled(async () => (await flow.get("missing")).id),
      });
    }
    return new Response("not found", { status: 404 });
  },
  async scheduled() {},
  async queue() {},
};
