// What crosses between Workers as workerd serve gives it (statewalker/cellb.dev#274): the reason
// phrase a response without a status text is sent with, `ctx.exports.default`, and which headers
// Worker code cannot change.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

/** A response with the status asked, and the status text if one is given (`?text=`). */
function answer(req) {
  const url = new URL(req.url);
  const status = Number(url.searchParams.get("status") ?? 200);
  const text = url.searchParams.get("text");
  // A status that takes no body (204) gets none.
  const body = [204, 205, 304].includes(status) ? null : `answered ${url.pathname}`;
  return new Response(body, {
    status,
    ...(text === null ? {} : { statusText: text }),
    headers: { "x-a": "1" },
  });
}

const outcome = (f) => {
  try {
    const v = f();
    return v === undefined ? "ok" : { ok: v };
  } catch (e) {
    return `${e?.constructor?.name}: ${e?.message}`;
  }
};
const settled = async (f) => {
  try {
    return { ok: await f() };
  } catch (e) {
    return `${e?.constructor?.name}: ${e?.message}`;
  }
};

/** What set(), append() and delete() do to `h`, and an invalid name and value after them. */
function changes(h) {
  return {
    set: outcome(() => h.set("x-new", "1")),
    append: outcome(() => h.append("x-new", "2")),
    delete: outcome(() => h.delete("x-none")),
    badName: outcome(() => h.set("bad name", "1")),
    badValue: outcome(() => h.set("x-v", "a\0b")),
    after: h.get("x-new"),
  };
}

/** The headers of `res`, of its clone and of its copies. */
const responseChanges = (res) => ({
  headers: changes(res.headers),
  clone: changes(res.clone().headers),
  copy: changes(new Response("y", res).headers),
  json: changes(Response.json({}, res).headers),
  headersCopy: changes(new Headers(res.headers)),
});

/** The headers of an incoming request, of its clone and of its copies. */
const requestChanges = (req) => ({
  headers: changes(req.headers),
  clone: changes(req.clone().headers),
  copy: changes(new Request(req).headers),
  copyWithInit: changes(new Request(req, { method: "POST", body: "x" }).headers),
  headersCopy: changes(new Headers(req.headers)),
});

/** A response as a caller sees it: status, status text, URL, whether it has a `cf`. */
const seen = (r) => [r.status, r.statusText, r.url, r.cf === undefined ? "no cf" : "cf"];

const STATUSES = [200, 201, 204, 299, 306, 404, 418, 425, 451, 499, 500, 509, 599];

export class Obj extends DurableObject {
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/request") return Response.json(requestChanges(req));
    if (url.pathname === "/exports") {
      const r = await this.ctx.exports.default.fetch("http://x/inner?status=404");
      return Response.json([r.status, r.statusText, await r.text()]);
    }
    return answer(req);
  }
  make(status, text) {
    return new Response("made", { status, ...(text === undefined ? {} : { statusText: text }) });
  }
}

export class Loop extends WorkerEntrypoint {
  async fetch(req) {
    if (new URL(req.url).pathname === "/request") return Response.json(requestChanges(req));
    return answer(req);
  }
  make(status, text) {
    return new Response("made", { status, ...(text === undefined ? {} : { statusText: text }) });
  }
  echo(res) {
    return res;
  }
  async fetched() {
    return await this.ctx.exports.Loop.fetch("http://x/inner?status=404");
  }
  takeRequest(req) {
    return changes(req.headers).set;
  }
  takeHeaders(h) {
    return changes(h).set;
  }
}

/** Statuses and status texts across each boundary, the URL a caller sees, copies, RPC. */
async function cross(env, ctx) {
  const obj = env.OBJ.getByName("cross");
  const via = {
    loop: (path) => ctx.exports.Loop.fetch(`http://x${path}`),
    default: (path) => ctx.exports.default.fetch(`http://x${path}`),
    object: (path) => obj.fetch(`http://x${path}`),
  };
  const out = {};
  for (const [name, fetchVia] of Object.entries(via)) {
    const statuses = [];
    for (const s of STATUSES) {
      const r = await fetchVia(`/inner?status=${s}`);
      statuses.push([r.status, r.statusText]);
      await r.arrayBuffer();
    }
    out[name] = {
      statuses,
      explicitEmpty: seen(await fetchVia("/inner?status=404&text=")),
      custom: seen(await fetchVia("/inner?status=404&text=Gone%20away")),
      url: seen(await fetchVia("/inner?status=201#fragment")),
    };
  }
  const crossed = await via.loop("/inner?status=404");
  out.copies = {
    copy: new Response("y", crossed).statusText,
    clone: crossed.clone().statusText,
    json: Response.json({}, crossed).statusText,
    local: new Response("x", { status: 404 }).statusText,
    localEmpty: new Response("x", { status: 404, statusText: "" }).statusText,
    redirect: Response.redirect("http://x/y", 301).statusText,
  };
  out.rpc = {
    make: seen(await ctx.exports.Loop.make(404)),
    makeEmpty: seen(await ctx.exports.Loop.make(404, "")),
    echo: seen(await ctx.exports.Loop.echo(new Response("e", { status: 404 }))),
    fetched: seen(await ctx.exports.Loop.fetched()),
    objectMake: seen(await obj.make(404)),
  };
  return out;
}

/** The assets binding answers as another Worker: workerd's reason phrases, the request's URL. */
async function assets(env) {
  const a = await env.ASSETS.fetch("http://x/a.txt");
  const etag = a.headers.get("etag");
  return {
    asset: seen(a),
    missing: seen(await env.ASSETS.fetch("http://x/missing.txt")),
    head: seen(await env.ASSETS.fetch("http://x/a.txt", { method: "HEAD" })),
    post: seen(await env.ASSETS.fetch("http://x/a.txt", { method: "POST" })),
    notModified: seen(
      await env.ASSETS.fetch("http://x/a.txt", { headers: { "if-none-match": etag } }),
    ),
  };
}

/** `ctx.exports.default`: the default export's own entrypoint, its RPC as workerd checks it. */
async function exports(env, ctx) {
  const ex = ctx.exports;
  const d = ex.default;
  const inner = async (stub) => {
    const r = await stub.fetch("http://x/inner?status=404");
    return [r.status, r.statusText, await r.text()];
  };
  return {
    keys: Object.keys(ex),
    type: typeof d,
    same: d === ex.default,
    fetch: await settled(() => inner(d)),
    props: await settled(async () => (await d({ props: { a: 1 } }).fetch("http://x/props")).text()),
    noProps: await settled(async () => (await d.fetch("http://x/props")).text()),
    greet: await settled(() => d.greet("a")),
    greetNone: await settled(() => d.greet()),
    greetTwo: await settled(() => d.greet("a", "b")),
    wide: await settled(() => d.wide("a")),
    value: await settled(() => d.value(1)),
    missing: await settled(() => d.missing(1)),
    reserved: await settled(() => d.alarm(1)),
    fromObject: await settled(async () => (await env.OBJ.getByName("x").fetch("http://x/exports")).json()),
  };
}

/** Which headers Worker code can change. */
async function immutable(req, env, ctx) {
  const obj = env.OBJ.getByName("immutable");
  const rewritten = new HTMLRewriter().transform(await ctx.exports.Loop.fetch("http://x/inner"));
  return {
    request: requestChanges(req),
    objectRequest: await (await obj.fetch("http://x/request")).json(),
    loopRequest: await (await ctx.exports.Loop.fetch("http://x/request")).json(),
    objectResponse: responseChanges(await obj.fetch("http://x/inner")),
    loopResponse: responseChanges(await ctx.exports.Loop.fetch("http://x/inner")),
    defaultResponse: responseChanges(await ctx.exports.default.fetch("http://x/inner")),
    asset: responseChanges(await env.ASSETS.fetch("http://x/a.txt")),
    missingAsset: responseChanges(await env.ASSETS.fetch("http://x/missing.txt")),
    redirect: responseChanges(Response.redirect("http://x/y", 302)),
    error: changes(Response.error().headers),
    local: responseChanges(new Response("x", { headers: { "x-a": "1" } })),
    json: changes(Response.json({}).headers),
    rewritten: changes(rewritten.headers),
    rpc: {
      request: await ctx.exports.Loop.takeRequest(req.clone()),
      headers: await ctx.exports.Loop.takeHeaders(req.headers),
      localHeaders: await ctx.exports.Loop.takeHeaders(new Headers()),
      fetched: changes((await ctx.exports.Loop.fetched()).headers).set,
    },
  };
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    switch (url.pathname) {
      case "/inner":
      case "/reason":
        return answer(req);
      case "/props":
        return new Response(JSON.stringify(ctx.props));
      case "/request":
        return Response.json(requestChanges(req));
      case "/redirect":
        return Response.redirect("http://x/y", 302);
      case "/json":
        return Response.json({ made: true }, { status: 201 });
      case "/throw":
        throw new Error("thrown on purpose");
      case "/pass":
        ctx.passThroughOnException();
        throw new Error("thrown on purpose, passing through");
      case "/cross":
        return Response.json(await cross(env, ctx));
      case "/assets":
        return Response.json(await assets(env));
      case "/exports":
        return Response.json(await exports(env, ctx));
      case "/immutable":
        return Response.json(await immutable(req, env, ctx));
    }
    return new Response("not found", { status: 404 });
  },
  greet(arg, env, ctx) {
    return `hi ${arg} ${typeof env.OBJ} ${typeof ctx.waitUntil}`;
  },
  wide(a, b, env, ctx) {
    return "wide";
  },
  value: 42,
};
