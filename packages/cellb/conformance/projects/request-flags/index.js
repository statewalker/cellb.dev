// workerd's compatibility flags of `Request` and `fetch()` (statewalker/cellb.dev#274): the
// methods a Request takes (upper_case_all_http_methods), its `cache` modes (cache_option_enabled,
// cache_no_cache_enabled, cache_reload_enabled), and what a Fetcher sends for them: the headers a
// cache mode adds and the `cf` the far side reads (cache_option_preserves_cache_control). The same
// code runs under each project's date and flags (request-flags*).

/** What `f` gives, or the error it throws, as text. */
function outcome(f) {
  try {
    const v = f();
    return v === undefined ? "<undefined>" : v;
  } catch (e) {
    return `${e.name}: ${e.message}`;
  }
}

/** Whether `f()` throws or returns a promise, and what the promise settles to. */
async function settled(f) {
  let p;
  try {
    p = f();
  } catch (e) {
    return `threw ${e.name}: ${e.message}`;
  }
  try {
    const res = await p;
    return `resolved ${res.status}`;
  } catch (e) {
    return `rejected ${e.name}: ${e.message}`;
  }
}

const URL_ = "http://x/";
const METHODS = [
  "get", "Get", "POST", "put", "delete", "head", "options",
  "patch", "Patch", "PATCH", "purge", "propfind", "PROPPATCH", "msearch", "M-SEARCH",
  "query", "ban", "acl", "notify", "unsubscribe", "Search", "mkcol",
  "track", "connect", "CONNECT", "Connect", "foo", "FOO", "pätch", "ſearch", "", " GET", null, 7,
];
const CACHES = [
  "no-store", "no-cache", "reload", "default", "force-cache", "only-if-cached", "NO-STORE",
  "bogus", null, "",
];

/** What the callee of `ctx.exports.default.fetch()` saw (`/echo`), or why the call failed. */
async function sent(ctx, input, init) {
  try {
    const res = await ctx.exports.default.fetch(typeof input === "function" ? input() : input, init);
    return await res.json();
  } catch (e) {
    return `${e.name}: ${e.message}`;
  }
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    switch (pathname) {
      case "/echo":
        return Response.json({
          method: request.method,
          cacheControl: request.headers.get("cache-control"),
          pragma: request.headers.get("pragma"),
          cache: outcome(() => request.cache),
          cf: request.cf ?? null,
          frozen: Object.isFrozen(request.cf),
        });
      case "/methods":
        return Response.json({
          request: Object.fromEntries(
            METHODS.map((m) => [String(m), outcome(() => new Request(URL_, { method: m }).method)]),
          ),
          absent: outcome(() => new Request(URL_, { method: undefined }).method),
          copied: outcome(() => new Request(new Request(URL_, { method: "PATCH" })).method),
          replaced: outcome(
            () => new Request(new Request(URL_, { method: "put" }), { method: "delete" }).method,
          ),
          asInit: outcome(() => new Request("http://y/", new Request(URL_, { method: "PATCH" })).method),
          fetch: await settled(() => fetch(URL_, { method: "foo" })),
          fetchConnect: await settled(() => fetch(URL_, { method: "connect" })),
          sent: await sent(ctx, "http://x/echo", { method: "patch" }),
          sentPurge: await sent(ctx, "http://x/echo", { method: "PURGE" }),
        });
      case "/cache": {
        const modes = Object.fromEntries(
          CACHES.map((c) => [String(c), outcome(() => new Request(URL_, { cache: c }).cache)]),
        );
        return Response.json({
          prototype: "cache" in Request.prototype,
          instance: "cache" in new Request(URL_),
          none: outcome(() => new Request(URL_).cache),
          absent: outcome(() => new Request(URL_, { cache: undefined }).cache),
          modes,
          copied: outcome(() => new Request(new Request(URL_, { cache: "no-store" })).cache),
          cloned: outcome(() => new Request(URL_, { cache: "no-store" }).clone().cache),
          replaced: outcome(
            () => new Request(new Request(URL_, { cache: "no-store" }), { method: "POST" }).cache,
          ),
          asInit: outcome(() => new Request("http://y/", new Request(URL_, { cache: "no-store" })).cache),
          // Checked before the method: the dictionary's checks come first.
          beforeMethod: outcome(() => new Request(URL_, { cache: "bogus", method: "foo" }).cache),
          cacheControl: outcome(
            () => new Request(URL_, { cache: "no-store", cf: { cacheControl: "max-age=1" } }).cache,
          ),
          cacheControlTtl: outcome(
            () => new Request(URL_, { cf: { cacheControl: "max-age=1", cacheTtl: 5 } }).method,
          ),
          fetch: await settled(() => fetch(URL_, { cache: "default" })),
          fetchTtl: await settled(() => fetch(URL_, { cache: "no-store", cf: { cacheTtl: 5 } })),
        });
      }
      case "/cache-sent": {
        const out = {};
        for (const mode of ["no-store", "no-cache", "reload"]) {
          out[mode] = await sent(ctx, "http://x/echo", { cache: mode });
          out[`${mode} with headers`] = await sent(ctx, "http://x/echo", {
            cache: mode,
            headers: { "cache-control": "max-age=5", pragma: "x" },
          });
        }
        out.request = await sent(
          ctx,
          () => new Request("http://x/echo", { cache: "no-store", cf: { a: 1 } }),
        );
        out.cacheTtl = await sent(ctx, "http://x/echo", { cache: "no-store", cf: { cacheTtl: 5 } });
        out.noStoreTtl = await sent(ctx, "http://x/echo", {
          cache: "no-store",
          cf: { cacheTtl: -1 },
        });
        out.noCacheTtl = await sent(ctx, "http://x/echo", { cache: "no-cache", cf: { cacheTtl: 5 } });
        return Response.json(out);
      }
      case "/cf": {
        const given = { a: 1, nested: { b: [2] } };
        const req = new Request(URL_, { cf: given });
        const toEcho = new Request("http://x/echo", { cf: given, method: "POST", body: "x" });
        return Response.json({
          none: outcome(() => new Request(URL_).cf),
          given: req.cf,
          same: req.cf === given,
          frozen: Object.isFrozen(req.cf),
          cloned: req.clone().cf,
          clonedSame: req.clone().cf === req.cf,
          copied: new Request(req).cf,
          replaced: new Request(req, { cf: { c: 3 } }).cf,
          kept: new Request(req, { cf: undefined }).cf,
          asInit: new Request("http://y/", req).cf,
          sent: await sent(ctx, "http://x/echo", { cf: given }),
          sentRequest: await sent(ctx, () => toEcho),
          sentTtl: await sent(ctx, "http://x/echo", { cf: { cacheTtl: 5 } }),
          sentTtlFraction: await sent(ctx, "http://x/echo", { cf: { cacheTtl: 2.5 } }),
          sentNoStoreTtl: await sent(ctx, "http://x/echo", { cf: { cacheTtl: -1 } }),
          sentCacheControl: await sent(ctx, "http://x/echo", { cf: { cacheControl: "max-age=9" } }),
          sentNone: await sent(ctx, "http://x/echo"),
        });
      }
      case "/trace":
        return Response.json({
          request: outcome(() => new Request(URL_, { method: "trace" }).method),
          sent: await sent(ctx, "http://x/echo", { method: "TRACE" }),
        });
    }
    return new Response("not found", { status: 404 });
  },
};
