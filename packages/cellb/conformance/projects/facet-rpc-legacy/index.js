// A facet's stub is a Durable Object stub over JS RPC (statewalker/cellb.dev#551): what the facet
// throws reaches the caller tunneled, in the facet's error serialization mode, marked `remote`
// and with the object's `durableObjectId`; its results are copied in that mode; a method it lacks
// is workerd's TypeError; a facet that resets fails its callers as a Durable Object does, and a
// new stub's call starts it again. The two projects facet-rpc (enhanced_error_serialization) and
// facet-rpc-legacy share this file; only their wrangler.jsonc differs.
import { DurableObject, RpcTarget } from "cloudflare:workers";

class CodedError extends TypeError {
  constructor(message) {
    super(message);
    this.code = "E_CODED"; // an own property, which enhanced serialization keeps
  }
}

export class Child extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Which instance answers: a new one after a reset.
    this.instance = crypto.randomUUID();
  }
  ping() {
    return this.instance;
  }
  throwsSync() {
    throw new CodedError("sync throw");
  }
  async rejects() {
    throw new CodedError("async reject");
  }
  throwsString() {
    throw "a string";
  }
  throwsNamed() {
    const e = new Error("named");
    e.name = "MyError";
    throw e;
  }
  throwsDom() {
    throw new DOMException("dom one", "DataCloneError");
  }
  result() {
    const e = new RangeError("in a result");
    e.code = "E_RESULT";
    return { e, date: new Date(0), map: new Map([[1, 2]]), nested: [new TypeError("t")] };
  }
  target() {
    return new (class extends RpcTarget {
      boom() {
        throw new CodedError("from a target");
      }
    })();
  }
  abortMe() {
    this.ctx.abort("facet abort");
    return "returned";
  }
  async blocks() {
    await this.ctx.blockConcurrencyWhile(async () => {
      throw new CodedError("facet block failed");
    });
    return "returned";
  }
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/throw") throw new CodedError("fetch throw");
    if (path === "/abort") this.ctx.abort("fetch abort");
    return new Response(this.instance);
  }
}

/** A facet class without a fetch() handler. */
export class Quiet extends DurableObject {
  ping() {
    return "quiet";
  }
}

/** What a caller sees of what crossed (no stack: its text is the runtime's). */
function seen(e, parentId) {
  if (typeof e !== "object" || e === null) return { thrown: typeof e, value: String(e) };
  const own = Object.getOwnPropertyNames(e).filter((k) => k !== "stack");
  const props = {};
  for (const k of own)
    if (k !== "message")
      props[k] = k === "durableObjectId" ? (e[k] === parentId ? "the parent's" : typeof e[k]) : e[k];
  return { type: e.constructor?.name, name: e.name, message: e.message, own, props };
}

/** A copied value as JSON can show it. */
function shape(v, parentId) {
  if (v instanceof Error || v instanceof DOMException) return seen(v, parentId);
  if (v instanceof Date) return { date: v.toISOString() };
  if (v instanceof Map) return { map: [...v] };
  if (Array.isArray(v)) return v.map((x) => shape(x, parentId));
  if (v && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, parentId)]));
  return v;
}

export class Sup extends DurableObject {
  starts = 0;
  facet(name, cls = this.ctx.exports.Child) {
    return this.ctx.facets.get(name, () => {
      this.starts++;
      return { class: cls };
    });
  }
  async fetch(request) {
    const parentId = this.ctx.id.toString();
    const settle = async (f) => {
      try {
        return { result: await f() };
      } catch (e) {
        return { error: seen(e, parentId) };
      }
    };
    const path = new URL(request.url).pathname;
    const out = {};
    if (path === "/errors") {
      // The first call starts the facet; the later ones reach it started.
      const f = this.facet("errors");
      out.first = await settle(() => f.throwsSync());
      out.sync = await settle(() => f.throwsSync());
      out.async = await settle(() => f.rejects());
      out.string = await settle(() => f.throwsString());
      out.named = await settle(() => f.throwsNamed());
      out.dom = await settle(() => f.throwsDom());
      out.missing = await settle(() => f.nope());
      out.fetchThrow = await settle(async () => (await f.fetch("http://facet/throw")).status);
      out.target = await settle(async () => (await f.target()).boom());
      // two calls that both start a facet
      const g = this.facet("concurrent");
      out.concurrent = await Promise.all([
        settle(() => g.throwsSync()),
        settle(() => g.rejects()),
      ]);
      // a new stub of a started facet
      out.newStub = await settle(() => this.facet("errors").rejects());
      out.missingFirst = await settle(() => this.facet("missing").nope());
      out.noFetch = await settle(async () => {
        const q = this.facet("quiet", this.ctx.exports.Quiet);
        await q.ping();
        return (await q.fetch("http://facet/")).status;
      });
    }
    if (path === "/results") {
      const f = this.facet("results");
      out.result = await settle(async () => shape(await f.result(), parentId));
    }
    if (path === "/reset") {
      const before = this.starts;
      const s1 = this.facet("reset");
      const s2 = this.facet("reset"); // not used before the reset
      const first = await s1.ping();
      const which = async (stub, before) => {
        const r = await settle(() => stub.ping());
        return typeof r.result === "string" ? (r.result === before ? "same" : "fresh") : r;
      };
      out.abort = await settle(() => s1.abortMe());
      out.again = await settle(() => s1.ping());
      out.unused = await which(s2, first);
      out.newStub = await which(this.facet("reset"), first);
      out.later = await settle(() => s1.ping());
      out.starts = this.starts - before;
      const b = this.facet("blocks");
      const unblocked = await b.ping();
      out.blocks = await settle(() => b.blocks());
      out.blocksAgain = await settle(() => b.ping());
      out.blocksNext = await which(this.facet("blocks"), unblocked);
      const h = this.facet("fetches");
      await h.ping();
      out.fetchAbort = await settle(async () => (await h.fetch("http://facet/abort")).status);
      out.fetchAgain = await settle(async () => (await h.fetch("http://facet/")).status);
      out.callAgain = await settle(() => h.ping());
    }
    return Response.json(out);
  }
}

export default {
  fetch(request, env) {
    return env.SUP.getByName("only").fetch(request);
  },
};
