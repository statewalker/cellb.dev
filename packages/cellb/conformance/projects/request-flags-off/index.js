// workerd's compatibility flags of `Request` and `fetch()` (statewalker/cellb.dev#274): the
// methods a Request takes (upper_case_all_http_methods), its `cache` modes (cache_option_enabled,
// cache_no_cache_enabled, cache_reload_enabled), and what a Fetcher sends for them: the headers a
// cache mode adds and the `cf` the far side reads (cache_option_preserves_cache_control); and the
// bodies it reads as iterables (fetch_iterable_type_support and its override adjustment). The same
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

/** The text of the body `f()` gives (a Response or a Request, or a promise of one), or why not. */
/** The bytes of a buffer, as hexadecimal pairs. */
const hex = (buffer) => Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join(" ");

async function text(f) {
  try {
    return await (await f()).text();
  } catch (e) {
    return `${e.name}: ${e.message}`;
  }
}

const enc = new TextEncoder();
const u8 = (s) => enc.encode(s);
class Base {
  toString() {
    return "inherited toString";
  }
}
class Sub extends Base {
  *[Symbol.iterator]() {
    yield u8("ignored");
  }
}
class Own {
  *[Symbol.iterator]() {
    yield u8("ignored");
  }
  toString() {
    return "class toString";
  }
}

/**
 * Bodies workerd reads as iterables under fetch_iterable_type_support (each value a chunk), and
 * as text without it; an object (not an Array) with its own `toString` or `Symbol.toPrimitive` is
 * text whatever its iterator under fetch_iterable_type_support_override_adjustment, unless it is
 * async iterable (fetch-test.js's fetchGen).
 */
const BODIES = {
  asyncGenerator: () =>
    (async function* () {
      yield u8("Hello ");
      yield u8("World!");
    })(),
  syncGenerator: () =>
    (function* () {
      yield u8("sync ");
      yield Promise.resolve(u8("promised"));
    })(),
  array: () => [u8("Hello "), u8("World!")],
  emptyArray: () => [],
  set: () => new Set([u8("set")]),
  emptyMap: () => new Map(),
  iterator: () => ({
    *[Symbol.iterator]() {
      yield u8("iterator");
    },
  }),
  asyncIterator: () => ({
    async *[Symbol.asyncIterator]() {
      yield u8("async iterator");
    },
  }),
  toString: () => ({
    *[Symbol.iterator]() {
      yield u8("ignored");
    },
    toString() {
      return "own toString";
    },
  }),
  classToString: () => new Own(),
  inherited: () => new Sub(),
  toPrimitive: () => ({
    *[Symbol.iterator]() {
      yield u8("ignored");
    },
    [Symbol.toPrimitive]() {
      return "toPrimitive";
    },
  }),
  asyncWithToString: () => ({
    async *[Symbol.asyncIterator]() {
      yield u8("async wins");
    },
    toString() {
      return "ignored";
    },
  }),
  arrayWithToString: () =>
    Object.assign([u8("array wins")], {
      toString() {
        return "array toString";
      },
    }),
  boxedString: () => new String("boxed"),
  object: () => ({ a: 1 }),
  string: () => "plain",
};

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
      case "/cf-kinds": {
        // A Request's and a Response's `cf` (statewalker/cellb.dev#567): what the dictionary takes,
        // the copy kept (the same object at each read, which Worker code may change), its copies.
        const kinds = {
          undefined: undefined,
          null: null,
          number: 5,
          string: "s",
          boolean: true,
          symbol: Symbol("s"),
          array: [1, 2],
          function: () => 1,
          bigint: { b: 1n },
          toJSON: { toJSON: () => ({ t: 1 }) },
          toJSONUndefined: { toJSON: () => undefined },
          nested: { a: { toJSON: () => 5 }, u: undefined },
          map: new Map([[1, 2]]),
        };
        const each = (make) =>
          Object.fromEntries(Object.entries(kinds).map(([k, cf]) => [k, outcome(() => make(cf))]));
        const given = { r: 1, n: { m: [1] } };
        const req = new Request(URL_, { cf: given });
        const res = new Response("x", { cf: given });
        given.r = 2;
        req.cf.added = true;
        res.cf.added = true;
        return Response.json({
          request: each((cf) => new Request(URL_, { cf }).cf),
          response: each((cf) => new Response("x", { cf }).cf),
          requestCf: [req.cf, req.cf === req.cf, Object.isFrozen(req.cf), "cf" in Request.prototype],
          responseCf: [res.cf, res.cf === res.cf, Object.isFrozen(res.cf), "cf" in Response.prototype],
          responseNone: outcome(() => new Response("x").cf),
          responseCopied: outcome(() => [new Response("y", res).cf, new Response("y", res).cf === res.cf]),
          responseCloned: outcome(() => [res.clone().cf, res.clone().cf === res.cf]),
          responseJson: outcome(() => [Response.json(1, { cf: { j: 1 } }).cf, Response.json(1, res).cf]),
          responseOfRequest: outcome(() => new Response("z", req).cf),
          responseRedirect: outcome(() => Response.redirect("http://y/").cf),
          responseError: outcome(() => Response.error().cf),
          // Checked as the dictionary is read: before its `cache`, and before a Response's status.
          beforeCache: outcome(() => new Request(URL_, { cf: 5, cache: "bogus" }).cf),
          beforeStatus: outcome(() => new Response("x", { cf: 5, status: 1 }).cf),
          copiedBeforeStatus: outcome(() => new Response("x", { cf: { b: 1n }, status: 1 }).cf),
          answer: await (async () => {
            try {
              const a = await ctx.exports.default.fetch("http://x/cf-answer");
              return a.cf ?? null;
            } catch (e) {
              return `${e.name}: ${e.message}`;
            }
          })(),
        });
      }
      case "/cf-answer":
        return new Response("answer", { cf: { far: 1 } });
      case "/echo-bytes":
        // What a Fetcher sent: the body's bytes, its framing and its content type.
        return Response.json({
          hex: hex(await request.arrayBuffer()),
          length: request.headers.get("content-length"),
          type: request.headers.get("content-type"),
        });
      case "/text-answer":
        return new Response("a\ud800b");
      case "/text-bytes": {
        // A text body with a lone surrogate (statewalker/cellb.dev#568): workerd's Body holds its
        // bytes as jsg converts a string, the surrogate as its own three bytes (WTF-8).
        const TEXTS = {
          high: "a\ud800b",
          low: "a\udc00b",
          atEnd: "a\ud800",
          reversed: "\udc00\ud800",
          pair: "a\ud83d\ude00b",
          stringObject: new String("s\ud800"),
          toString: { toString: () => "t\ud800" },
          plain: "plain",
        };
        const bytesOf = async (f) => {
          try {
            const r = await f();
            return { hex: hex(await r.arrayBuffer()), type: r.headers.get("content-type") };
          } catch (e) {
            return `${e.name}: ${e.message}`;
          }
        };
        const out = {};
        for (const [name, body] of Object.entries(TEXTS)) {
          out[name] = {
            response: await bytesOf(() => new Response(body)),
            request: await bytesOf(() => new Request(URL_, { method: "POST", body })),
            text: await text(() => new Response(body)),
            sent: await (async () => {
              try {
                const r = await ctx.exports.default.fetch("http://x/echo-bytes", { method: "POST", body });
                return await r.json();
              } catch (e) {
                return `${e.name}: ${e.message}`;
              }
            })(),
          };
        }
        const typed = new Request(URL_, { method: "POST", body: "a\ud800", headers: { "content-type": "x/y" } });
        const copied = new Request(new Request(URL_, { method: "POST", body: "c\ud800", headers: { h: "1" } }));
        const replaced = new Request(new Request(URL_, { method: "PUT", headers: { h: "2" } , body: "x" }), {
          body: "r\ud800",
        });
        out.kept = {
          typed: await bytesOf(() => typed),
          copied: [copied.headers.get("h"), await bytesOf(() => copied)],
          replaced: [replaced.method, replaced.headers.get("h"), await bytesOf(() => replaced)],
          cloned: await bytesOf(() => new Response("k\ud800").clone()),
          responseOfResponse: await bytesOf(() => new Response("z\ud800", new Response("y", { status: 201 }))),
          // (Its type is the host's, lower-cased: blob_standard_mime_type differs.)
          blob: hex(await (await new Response("b\ud800").blob()).arrayBuffer()),
          answer: await bytesOf(() => ctx.exports.default.fetch("http://x/text-answer")),
          answerLength: (await ctx.exports.default.fetch("http://x/text-answer")).headers.get("content-length"),
          json: await bytesOf(() => Response.json("j\ud800")),
          searchParams: await bytesOf(() => new Response(new URLSearchParams({ q: "\ud800" }))),
        };
        return Response.json(out);
      }
      case "/signal": {
        // The very signal given, which copies and clones keep (statewalker/cellb.dev#610); one a
        // request made without one holds is its own, which they do not keep.
        const c = new AbortController();
        const s = c.signal;
        const r = new Request(URL_, { signal: s });
        const fired = [];
        r.signal.addEventListener("abort", () => fired.push("request"));
        s.addEventListener("abort", () => fired.push("given"));
        r.signal.mark = "set on request.signal";
        const none = new Request(URL_);
        const out = {
          same: r.signal === s,
          stable: r.signal === r.signal,
          mark: s.mark ?? null,
          copied: new Request(r).signal === s,
          cloned: r.clone().signal === s,
          asInit: new Request("http://y/", r).signal === s,
          kept: new Request(r, {}).signal === s,
          dropped: outcome(() => {
            const d = new Request(r, { signal: null }).signal;
            return [d === s, d instanceof AbortSignal, d.aborted];
          }),
          replaced: outcome(() => {
            const t = new AbortController().signal;
            return new Request(r, { signal: t }).signal === t;
          }),
          none: [none.signal === none.signal, none.signal instanceof AbortSignal, none.signal.aborted],
          noneDistinct: new Request(URL_).signal === new Request(URL_).signal,
          noneCopied: new Request(none).signal === none.signal,
          noneCloned: none.clone().signal === none.signal,
          noneAsInit: new Request("http://y/", none).signal === none.signal,
          noneGiven: outcome(() => {
            const q = new Request(URL_, { signal: none.signal });
            return [q.signal === none.signal, new Request(q).signal === none.signal, q.clone().signal === none.signal];
          }),
          asInitReplaces: outcome(() => {
            const q = new Request(r, none);
            return [q.signal === s, q.signal === none.signal];
          }),
          aborted: outcome(() => {
            const a = AbortSignal.abort("why");
            const q = new Request(URL_, { signal: a });
            return [q.signal === a, q.signal.aborted, q.signal.reason];
          }),
          any: outcome(() => {
            const t = AbortSignal.any([s]);
            return new Request(URL_, { signal: t }).signal === t;
          }),
          incoming: [
            request.signal === request.signal,
            new Request(request).signal === request.signal,
            request.clone().signal === request.signal,
            new Request(URL_, { signal: request.signal }).signal === request.signal,
            new Request(new Request(URL_, { signal: request.signal })).signal === request.signal,
          ],
        };
        c.abort("stop");
        out.fired = fired;
        out.reason = r.signal.reason;
        return Response.json(out);
      }
      case "/trace":
        return Response.json({
          request: outcome(() => new Request(URL_, { method: "trace" }).method),
          sent: await sent(ctx, "http://x/echo", { method: "TRACE" }),
        });
      case "/echo-body":
        return new Response(`${request.method} ${await request.text()}`);
      case "/to307":
        return new Response(null, { status: 307, headers: { location: "/echo-body" } });
      case "/bodies": {
        const out = {};
        for (const [name, body] of Object.entries(BODIES)) {
          out[name] = {
            response: await text(() => new Response(body())),
            type: outcome(() => new Response(body()).headers.get("content-type")),
            request: await text(() => new Request(URL_, { method: "POST", body: body() })),
            sent: await text(() =>
              ctx.exports.default.fetch("http://x/echo-body", { method: "POST", body: body() }),
            ),
          };
        }
        // A body read as a stream is sent once: a redirect that must send it again fails.
        out.redirected = {
          generator: await text(() =>
            ctx.exports.default.fetch("http://x/to307", { method: "POST", body: BODIES.asyncGenerator() }),
          ),
          array: await text(() =>
            ctx.exports.default.fetch("http://x/to307", { method: "POST", body: BODIES.array() }),
          ),
        };
        // A stream's chunks are the values the iterator gives, promises awaited.
        const reader = new Response(BODIES.syncGenerator()).body?.getReader();
        out.chunks = reader
          ? [await reader.read(), await reader.read(), await reader.read()].map((r) =>
              r.done ? "done" : r.value instanceof Uint8Array ? `bytes ${r.value.length}` : typeof r.value,
            )
          : null;
        return Response.json(out);
      }
    }
    return new Response("not found", { status: 404 });
  },
};
