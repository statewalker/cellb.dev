// Errors as workerd serializes them, in the mode the project's compatibility settings choose:
// enhanced_error_serialization (on from 2026-04-21, `legacy_error_serialization` turns it off)
// or V8's native error encoding. Each boundary a value crosses serialized: structuredClone(),
// JS RPC (ctx.exports, a Durable Object stub, and an RpcTarget each of them returns: results,
// arguments, thrown errors), what their fetch() throws, Durable Object storage, a WebSocket's
// attachment and a queue message (JSON, the default, and V8). The four projects
// error-serialization{,-dated,-enhanced,-legacy} share this file; only their wrangler.jsonc
// differs.
import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";

class MyError extends Error {
  constructor(message) {
    super(message);
    this.name = "MyError"; // an own, enumerable name
  }
}
class ProtoError extends Error {}
ProtoError.prototype.name = "ProtoError"; // a name the prototype gives

const KINDS = {
  type: () => new TypeError("type"),
  range: () => Object.assign(new RangeError("range"), { code: "E_RANGE" }),
  eval: () => new EvalError("eval"),
  uri: () => new URIError("uri"),
  aggregate: () => new AggregateError([new Error("inner")], "aggregate"),
  suppressed: () => new SuppressedError(new Error("error"), new Error("suppressed"), "both"),
  custom: () => new MyError("custom"),
  proto: () => new ProtoError("proto"),
  cause: () => new Error("outer", { cause: new TypeError("inner") }),
  props: () => Object.assign(new Error("props"), { code: 42, detail: { a: 1 } }),
  dom: () => Object.assign(new DOMException("dom", "NotFoundError"), { extra: "x" }),
  wasm: () => new WebAssembly.CompileError("wasm"),
};
// Values thrown that are no errors.
const THROWN = { string: () => "boom", number: () => 42, object: () => ({ reason: "x" }) };

/** Every error is made here, so a stack that still names `atOrigin` is the sender's. */
function atOrigin(kind) {
  return (KINDS[kind] ?? THROWN[kind])();
}

const stackOf = (e) => {
  let stack;
  try {
    stack = e.stack;
  } catch {
    return "unreadable";
  }
  if (typeof stack !== "string") return stack === undefined ? "none" : typeof stack;
  const prop = Object.getOwnPropertyDescriptor(e, "stack");
  return {
    first: stack.split("\n")[0],
    // The sender's frames came along.
    origin: stack.includes("atOrigin"),
    // An own data property (what enhanced serialization restores), else an accessor.
    data: !!prop && "value" in prop,
    enumerable: !!prop?.enumerable,
  };
};

/** What arrived, field by field (JSON). */
function describe(e) {
  if (e === null || (typeof e !== "object" && typeof e !== "function"))
    return { value: e === undefined ? "undefined" : e };
  const own = Object.getOwnPropertyNames(e)
    .filter((k) => k !== "stack")
    .sort()
    .map((k) => (Object.getOwnPropertyDescriptor(e, k).enumerable ? k : `~${k}`));
  const d = {
    proto: Object.getPrototypeOf(e)?.constructor?.name ?? null,
    isError: e instanceof Error,
    name: e.name,
    message: e.message,
    own,
    stack: stackOf(e),
  };
  if ("code" in e) d.code = typeof e.code === "object" ? JSON.stringify(e.code) : e.code;
  if ("detail" in e) d.detail = JSON.stringify(e.detail);
  if ("extra" in e) d.extra = e.extra;
  if ("reason" in e) d.reason = e.reason;
  if ("remote" in e) d.remote = e.remote;
  if ("retryable" in e) d.retryable = e.retryable;
  if (e.cause !== undefined) d.cause = describe(e.cause);
  if (Array.isArray(e.errors)) d.errors = e.errors.map(describe);
  if ("error" in e && "suppressed" in e) {
    d.error = describe(e.error);
    d.suppressed = describe(e.suppressed);
  }
  return d;
}

const each = async (kinds, f) => {
  const out = {};
  for (const k of kinds) {
    try {
      out[k] = await f(k);
    } catch (e) {
      out[k] = { threw: e?.name ?? typeof e };
    }
  }
  return out;
};
const ALL = Object.keys(KINDS);
const THROWABLE = [...ALL, ...Object.keys(THROWN)];

/** What a stub's fetch() rejects with for each value its handler throws. */
const fetchFailures = (stub) =>
  each(THROWABLE, async (k) => {
    try {
      await stub.fetch(`https://errors/${k}`);
      return "resolved";
    } catch (e) {
      return describe(e);
    }
  });

/** What each boundary of an RPC target gives its caller: results, arguments, thrown values. */
async function rpc(target) {
  return {
    result: await each(ALL, async (k) => describe(await target.make(k))),
    arg: await each(ALL, (k) => target.echo(atOrigin(k))),
    thrown: await each(THROWABLE, async (k) => {
      try {
        await target.raise(k);
        return "resolved";
      } catch (e) {
        return describe(e);
      }
    }),
    // An error whose own property cannot be cloned: enhanced serialization refuses it.
    fnProp: await (async () => {
      try {
        const r = await target.echo(Object.assign(new Error("fn"), { fn() {} }));
        return { echoed: r.own };
      } catch (e) {
        return { threw: e?.name };
      }
    })(),
  };
}

/** The methods an RPC target answers. */
const targetMethods = {
  make: (kind) => atOrigin(kind),
  echo: (e) => describe(e),
  raise: (kind) => {
    throw atOrigin(kind);
  },
};

/** An RpcTarget a callee returns: its calls are RPCs into the Worker (or object) that sent it. */
class Target extends RpcTarget {
  make(kind) {
    return targetMethods.make(kind);
  }
  echo(e) {
    return targetMethods.echo(e);
  }
  raise(kind) {
    return targetMethods.raise(kind);
  }
}

export class Errors extends WorkerEntrypoint {
  async fetch(request) {
    return targetMethods.raise(new URL(request.url).pathname.slice(1));
  }
  make(kind) {
    return targetMethods.make(kind);
  }
  echo(e) {
    return targetMethods.echo(e);
  }
  raise(kind) {
    return targetMethods.raise(kind);
  }
  target() {
    return new Target();
  }
}

export class Obj extends DurableObject {
  async fetch(request) {
    return targetMethods.raise(new URL(request.url).pathname.slice(1));
  }
  make(kind) {
    return targetMethods.make(kind);
  }
  echo(e) {
    return targetMethods.echo(e);
  }
  raise(kind) {
    return targetMethods.raise(kind);
  }
  target() {
    return new Target();
  }
  async stored() {
    return each(ALL, async (k) => {
      await this.ctx.storage.put(k, atOrigin(k));
      return describe(await this.ctx.storage.get(k));
    });
  }
  async log(entry) {
    if (entry !== undefined)
      await this.ctx.storage.put("log", { ...(await this.ctx.storage.get("log")), ...entry });
    return (await this.ctx.storage.get("log")) ?? "none";
  }
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    const obj = env.OBJ.get(env.OBJ.idFromName("errors"));
    if (pathname === "/clone")
      return Response.json({
        cloned: await each(ALL, (k) => describe(structuredClone(atOrigin(k)))),
        fnProp: await each(["fn"], () =>
          describe(structuredClone(Object.assign(new Error("fn"), { fn() {} }))),
        ),
      });
    if (pathname === "/rpc") return Response.json(await rpc(ctx.exports.Errors));
    if (pathname === "/do") return Response.json(await rpc(obj));
    if (pathname === "/target") return Response.json(await rpc(await ctx.exports.Errors.target()));
    if (pathname === "/do-target") return Response.json(await rpc(await obj.target()));
    if (pathname === "/fetch")
      return Response.json({ svc: await fetchFailures(ctx.exports.Errors), do: await fetchFailures(obj) });
    if (pathname === "/storage") return Response.json(await obj.stored());
    if (pathname === "/ws")
      return Response.json(
        await each(ALL, (k) => {
          const server = new WebSocketPair()[1];
          server.serializeAttachment(atOrigin(k));
          return describe(server.deserializeAttachment());
        }),
      );
    if (pathname === "/queue/send") {
      // JSON by default (queues_json_messages), V8 serialization when asked for.
      const errors = {};
      for (const k of ALL) errors[k] = atOrigin(k);
      await env.QUEUE.send({ format: "json", errors });
      await env.QUEUE.send({ format: "v8", errors }, { contentType: "v8" });
      return Response.json({ sent: Object.keys(errors) });
    }
    if (pathname === "/queue/log") return Response.json(await obj.log());
    return new Response("not found", { status: 404 });
  },
  async queue(batch, env) {
    const obj = env.OBJ.get(env.OBJ.idFromName("errors"));
    for (const m of batch.messages) {
      const out = {};
      for (const [k, v] of Object.entries(m.body.errors)) out[k] = describe(v);
      await obj.log({ [m.body.format]: out });
      m.ack();
    }
  },
};
