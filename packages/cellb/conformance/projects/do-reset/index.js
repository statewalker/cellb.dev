// A Durable Object that resets: its blockConcurrencyWhile() callback throws, its constructor
// throws, its code calls ctx.abort(). What its callers get (workerd marks the error
// `durableObjectReset`; `remote` only for a fetch() that reached the object), what a call in
// flight gets, and which stubs reach a new instance: one whose first call reached the old
// instance stays broken, a new one (or one not used before) reaches a fresh instance. The two
// projects do-reset (enhanced_error_serialization) and do-reset-legacy share this file; only
// their wrangler.jsonc differs.
import { DurableObject } from "cloudflare:workers";

class CodedError extends TypeError {
  constructor(message) {
    super(message);
    this.code = "E_CODED"; // an own property, which enhanced serialization keeps
  }
}

const THROWN = {
  plain: () => new TypeError("plain"),
  coded: () => new CodedError("coded"),
  named: () => {
    const e = new Error("named");
    e.name = "MyError";
    return e;
  },
  string: () => "a string",
  dom: () => new DOMException("dom one", "DataCloneError"),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Obj extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Which instance answers: a new one after a reset.
    this.instance = crypto.randomUUID();
  }
  ping() {
    return this.instance;
  }
  async slow(ms) {
    await sleep(ms);
    return this.instance;
  }
  async fail(kind) {
    await this.ctx.blockConcurrencyWhile(async () => {
      throw THROWN[kind]();
    });
    return "returned";
  }
  async failCaught() {
    try {
      await this.ctx.blockConcurrencyWhile(async () => {
        throw new TypeError("caught in the method");
      });
    } catch {
      return "returned";
    }
  }
  abortWith(kind) {
    if (kind === "default") this.ctx.abort();
    else if (kind === "error") this.ctx.abort(new RangeError("a range"));
    else if (kind === "number") this.ctx.abort(42);
    else this.ctx.abort("a reason");
    return "returned";
  }
  abortCaught() {
    try {
      this.ctx.abort("caught abort");
    } catch {}
    return "returned";
  }
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/fail")
      await this.ctx.blockConcurrencyWhile(async () => {
        throw new CodedError("fetch failed");
      });
    if (pathname === "/abort") this.ctx.abort("fetch abort");
    return new Response(this.instance);
  }
}

// Its constructor throws.
export class Throws extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    throw new RangeError("constructor threw");
  }
  ping() {
    return "pong";
  }
}

// Its constructor's blockConcurrencyWhile() callback throws.
export class Blocks extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      throw new CodedError("constructor's block failed");
    });
  }
  ping() {
    return "pong";
  }
}

/** An error as a caller sees it: its type, name, message and own properties, in order. */
function seen(e) {
  if (typeof e !== "object" || e === null) return { thrown: typeof e, value: String(e) };
  const own = Object.getOwnPropertyNames(e).filter((k) => k !== "stack");
  const props = {};
  for (const k of own)
    if (k !== "message") props[k] = k === "durableObjectId" ? typeof e[k] : e[k];
  return { type: e.constructor?.name, name: e.name, message: e.message, own, props };
}

async function settle(f) {
  try {
    return { result: await f() };
  } catch (e) {
    return { error: seen(e) };
  }
}

const text = async (res) => (await res).text();

export default {
  async fetch(req, env) {
    const { pathname } = new URL(req.url);
    const out = {};
    if (pathname === "/kinds") {
      // What the callback threw, as each caller gets it.
      for (const kind of Object.keys(THROWN))
        out[kind] = await settle(() => env.OBJ.getByName(`kind-${kind}`).fail(kind));
      // The method catches the failure: its call fails all the same.
      out.caught = await settle(() => env.OBJ.getByName("caught").failCaught());
    }
    if (pathname === "/stubs") {
      const used = env.OBJ.getByName("stubs");
      const unused = env.OBJ.getByName("stubs");
      const first = await used.ping();
      // A call in flight when the object resets fails with the reset.
      const slow = settle(() => used.slow(300));
      await sleep(30);
      const breaker = env.OBJ.getByName("stubs");
      out.fail = await settle(() => breaker.fail("coded"));
      out.inFlight = await slow;
      // The stubs that reached the old instance stay broken.
      out.breakerAgain = await settle(() => breaker.ping());
      out.usedAgain = await settle(() => used.ping());
      out.usedFetch = await settle(() => text(used.fetch("http://do/")));
      // One made before but not used yet, and a new one, reach a fresh instance.
      const fresh = await settle(() => unused.ping());
      const next = await settle(() => env.OBJ.getByName("stubs").ping());
      out.unused = {
        fresh: typeof fresh.result === "string" && fresh.result !== first,
        sameAsNext: fresh.result === next.result,
      };
      out.byId = (await env.OBJ.get(env.OBJ.idFromName("stubs")).ping()) === next.result;
    }
    if (pathname === "/abort") {
      for (const kind of ["reason", "default", "error", "number"])
        out[kind] = await settle(() => env.OBJ.getByName(`abort-${kind}`).abortWith(kind));
      out.caught = await settle(() => env.OBJ.getByName("abort-caught").abortCaught());
      const stub = env.OBJ.getByName("abort-again");
      const first = await stub.ping();
      out.aborted = await settle(() => stub.abortWith("reason"));
      out.again = await settle(() => stub.ping());
      const next = await settle(() => env.OBJ.getByName("abort-again").ping());
      out.next = typeof next.result === "string" && next.result !== first;
    }
    if (pathname === "/constructor") {
      const stub = env.THROWS.getByName("t");
      out.first = await settle(() => stub.ping());
      out.again = await settle(() => stub.ping());
      // A new stub builds a new instance, whose constructor throws again.
      out.next = await settle(() => env.THROWS.getByName("t").ping());
      out.fetch = await settle(() => text(env.THROWS.getByName("t").fetch("http://do/")));
      out.blocks = await settle(() => env.BLOCKS.getByName("b").ping());
      out.blocksFetch = await settle(() => text(env.BLOCKS.getByName("b").fetch("http://do/")));
    }
    if (pathname === "/fetch") {
      const stub = env.OBJ.getByName("fetch");
      const first = await text(stub.fetch("http://do/"));
      out.fail = await settle(() => text(stub.fetch("http://do/fail")));
      out.again = await settle(() => text(stub.fetch("http://do/")));
      out.rpc = await settle(() => stub.ping());
      const next = await settle(() => text(env.OBJ.getByName("fetch").fetch("http://do/")));
      out.next = typeof next.result === "string" && next.result !== first;
      out.abort = await settle(() => text(env.OBJ.getByName("fetch-abort").fetch("http://do/abort")));
    }
    return Response.json(out);
  },
};
