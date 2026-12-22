// What a service binding's fetch() does with a redirect the other side answers, as workerd gives
// it through Miniflare (statewalker/cellb.dev#532): it follows it as the request's `redirect` mode
// asks (fetcher-redirects: the other kinds of Fetcher, as `workerd serve` gives them).
import { WorkerEntrypoint } from "cloudflare:workers";

/**
 * The far side: `/to?status=&to=` answers that status (with `to` as its Location, if given),
 * `/chain?n=` redirects n times before it echoes, `/cf` echoes the request's `cf`, anything else
 * echoes what it received (its headers: the body's framing too, as the Fetcher sends it).
 */
async function far(req, who) {
  const url = new URL(req.url);
  const q = url.searchParams;
  if (url.pathname === "/to" || url.pathname === "/pass") {
    const status = Number(q.get("status") ?? 302);
    const headers = { "x-who": who };
    if (q.has("to")) headers.location = q.get("to");
    const body = [204, 205, 304].includes(status) ? null : "a redirect's body";
    return new Response(body, { status, headers });
  }
  if (url.pathname === "/cf") return Response.json({ cf: req.cf ?? null });
  if (url.pathname === "/gz-manual") return gzManual(`hello from ${who}\n`);
  if (url.pathname === "/chain") {
    const n = Number(q.get("n"));
    if (n > 0) return new Response(null, { status: 302, headers: { location: `/chain?n=${n - 1}` } });
  }
  const body = req.body === null ? null : await req.text();
  const headers = [...req.headers];
  return Response.json(
    { who, method: req.method, url: req.url, redirect: req.redirect, body, headers: Object.fromEntries(headers) },
    { headers: { "x-method": req.method } },
  );
}

/** An answer of bytes already gzipped, sent as they are (statewalker/cellb.dev#574). */
async function gzManual(text) {
  const gzipped = await new Response(
    new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
  ).arrayBuffer();
  return new Response(gzipped, { encodeBody: "manual", headers: { "content-encoding": "gzip" } });
}

/** A manual gzip answer through a Fetcher, as its caller reads it: decoded. */
async function encodedAnswer(send) {
  const r = await send("http://x/gz-manual");
  return { status: r.status, encoding: r.headers.get("content-encoding"), text: await r.text() };
}

/** What a caller sees of a response (or the error its fetch rejected with). */
async function seen(promise) {
  try {
    const r = await promise;
    const text = await r.text();
    let body = text;
    try {
      body = JSON.parse(text);
    } catch {}
    return {
      status: r.status,
      statusText: r.statusText,
      url: r.url,
      redirected: r.redirected,
      location: r.headers.get("location"),
      method: r.headers.get("x-method"),
      body,
    };
  } catch (e) {
    return `${e?.constructor?.name}: ${e?.message}`;
  }
}

const stream = (text) =>
  new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(text));
      c.close();
    },
  });

/** Locations a redirect may give, as Worker code would write them in its answer. */
const LOCATIONS = [
  "file:///x",
  "foo://x/y",
  "foo://",
  "http://u:p@x/echo",
  "HTTP://X/Echo",
  "HtTp://x/echo",
  "http://x",
  "http://x/%zz",
  "http://x/\u00e9",
  "/\u00e9?q=\u00e9",
  "http://\u00e9.example/",
  "http://x/echo?a=%20b c",
  "http://x/a\tb",
  "http://1.2.3.4/echo",
  "http://[::1]/echo",
  "///echo",
  "http:echo",
  "\\\\other\\echo",
  "ws://x/echo",
  "wss://x/echo",
  "http://ex ample/",
  "//",
  "https:",
  "http://x:99999/",
  "javascript:alert(1)",
  "about:blank",
  "x:",
  "foo:bar",
  "blob:http://x/uuid",
  "#frag",
];

/** Every case through one Fetcher: `send(input, init)` is its fetch(). */
async function cases(send) {
  const out = {};
  const to = (status, location) =>
    `http://x/to?status=${status}${location === undefined ? "" : `&to=${encodeURIComponent(location)}`}`;
  for (const s of [301, 302, 303, 307, 308]) out[`get${s}`] = await seen(send(to(s, "/echo")));
  for (const s of [300, 304, 305, 306]) out[`get${s}`] = await seen(send(to(s, "/echo")));
  out.noLocation = await seen(send(to(301)));
  for (const s of [301, 302, 303, 307, 308])
    out[`post${s}`] = await seen(
      send(to(s, "/echo"), { method: "POST", body: "data", headers: { "x-custom": "1" } }),
    );
  for (const s of [301, 303, 307])
    out[`put${s}`] = await seen(send(to(s, "/echo"), { method: "PUT", body: "data" }));
  for (const s of [301, 303]) out[`head${s}`] = await seen(send(to(s, "/echo"), { method: "HEAD" }));
  out.delete303 = await seen(send(to(303, "/echo"), { method: "DELETE" }));
  out.options303 = await seen(send(to(303, "/echo"), { method: "OPTIONS" }));
  out.patch301 = await seen(send(to(301, "/echo"), { method: "PATCH", body: "x" }));
  out.lowerPost301 = await seen(send(to(301, "/echo"), { method: "post", body: "x" }));
  for (const s of [301, 303, 307])
    out[`stream${s}`] = await seen(
      send(to(s, "/echo"), { method: "POST", body: stream("streamed"), duplex: "half" }),
    );
  out.request307 = await seen(send(new Request(to(307, "/echo"), { method: "POST", body: "data" })));
  out.requestCopy307 = await seen(
    send(new Request(new Request(to(307, "/echo"), { method: "POST", body: "data" }))),
  );
  out.bytes307 = await seen(
    send(to(307, "/echo"), { method: "POST", body: new TextEncoder().encode("bytes") }),
  );
  out.form307 = await seen(
    send(to(307, "/echo"), { method: "POST", body: new URLSearchParams({ a: "1" }) }),
  );
  out.blob307 = await seen(
    send(to(307, "/echo"), { method: "POST", body: new Blob(["blob"], { type: "x/y" }) }),
  );
  out.sameOrigin = await seen(send(to(302, "/echo"), { headers: { authorization: "Bearer t" } }));
  out.crossOrigin = await seen(
    send(to(302, "http://other.example/echo"), {
      headers: { authorization: "Bearer t", cookie: "c=1", "x-custom": "1" },
    }),
  );
  out.otherScheme = await seen(send(to(302, "https://x/echo")));
  out.otherPort = await seen(send(to(302, "http://x:8080/echo")));
  out.relative = await seen(send(to(302, "echo?a=1")));
  out.dotted = await seen(send(to(302, "../echo/./b")));
  out.query = await seen(send(to(302, "?status=200")));
  out.schemeRelative = await seen(send(to(302, "//other.example/echo")));
  out.fragment = await seen(send(to(302, "/echo#frag")));
  out.fragmentIn = await seen(send(`${to(302, "/echo")}#in`));
  out.fragmentFirst = await seen(send("http://x/echo#in"));
  out.spaces = await seen(send(to(302, " /echo ")));
  out.invalid = await seen(send(to(302, "http://[")));
  out.mailto = await seen(send(to(302, "mailto:a@b")));
  out.ftp = await seen(send(to(302, "ftp://x/echo")));
  out.data = await seen(send(to(302, "data:text/plain,hi")));
  out.locations = {};
  for (const l of LOCATIONS) out.locations[l] = await seen(send(to(302, l)));
  out.chain20 = await seen(send("http://x/chain?n=20"));
  out.chain21 = await seen(send("http://x/chain?n=21#f"));
  out.cfDirect = await seen(send("http://x/cf", { cf: { a: 1 } }));
  out.cfRedirected = await seen(send(to(302, "/cf"), { cf: { a: 1 } }));
  out.manual = await seen(send(to(301, "/echo"), { redirect: "manual" }));
  out.manualUpper = await seen(send(to(301, "/echo"), { redirect: "MANUAL" }));
  out.followUpper = await seen(send(to(301, "/echo"), { redirect: "Follow" }));
  out.error = await seen(send(to(301, "/echo"), { redirect: "error" }));
  out.bogus = await seen(send(to(301, "/echo"), { redirect: "bogus" }));
  out.manualRequest = await seen(send(new Request(to(301, "/echo"), { redirect: "manual" })));
  out.followOverride = await seen(
    send(new Request(to(301, "/echo"), { redirect: "manual" }), { redirect: "follow" }),
  );
  out.caller = await (async () => {
    const q = new Request(to(301, "/echo"), { method: "POST", body: "d" });
    const r = await send(q);
    return [q.method, q.bodyUsed, q.redirect, q.url, r.url];
  })();
  out.clone = await (async () => {
    const r = await send(to(302, "/echo"));
    const c = r.clone();
    return [r.url, r.redirected, c.url, c.redirected, new Response("x", r).redirected];
  })();
  return out;
}

export class Hop extends WorkerEntrypoint {
  fetch(req) {
    return far(req, "hop");
  }
  fail() {
    throw new RangeError("refused");
  }
}

/**
 * A loaded Worker given the service bindings: its fetch() through them follows the redirect, and
 * the answer it reads has the URL it was redirected to and immutable headers.
 */
const LOADED = `export default {
  async fetch(req, env) {
    const out = {};
    for (const [name, binding] of [["hop", env.HOP], ["self", env.SELF]]) {
      const r = await binding.fetch("http://x/to?status=302&to=%2Fecho");
      let headers = "mutable";
      try {
        r.headers.set("x-test", "1");
      } catch (e) {
        headers = e.message;
      }
      const manual = await binding.fetch("http://x/to?status=302&to=%2Fecho", { redirect: "manual" });
      out[name] = {
        status: r.status,
        url: r.url,
        redirected: r.redirected,
        headers,
        echoed: (await r.json()).url,
        manual: [manual.status, manual.url, manual.redirected, await manual.text()],
      };
    }
    return Response.json(out);
  },
};`;

/**
 * A loaded Worker calling the Fetchers its loader gives it, and its own (`ctx.exports`): workerd's
 * caller isolate builds the request and follows its redirects, so they read the loaded code's
 * own date and flags (`fetch_redirect_error`, `strip_authorization_on_cross_origin_redirect`, the
 * methods and cache modes a request takes), not its loader's (statewalker/cellb.dev#609). An
 * error its loader's entrypoint throws keeps its class (`rpc`: dated before 2024-04-03, a Fetcher
 * takes no RPC calls in workerd, while CellB's always do).
 */
const LOADED_FETCHERS = `import { WorkerEntrypoint } from "cloudflare:workers";
const seen = ${seen};
const far = ${far};
const to = (status, location) =>
  "http://x/to?status=" + status + "&to=" + encodeURIComponent(location);
export class Own extends WorkerEntrypoint {
  fetch(req) {
    return far(req, "own");
  }
}
export default {
  async fetch(req, env, ctx) {
    const q = new URL(req.url).searchParams;
    const out = {};
    const fetchers = [["hop", env.HOP], ["self", env.SELF]];
    if (q.has("own")) fetchers.push(["own", ctx.exports.Own]);
    for (const [name, binding] of fetchers) {
      out[name] = {
        error: await seen(binding.fetch(to(301, "/echo"), { redirect: "error" })),
        crossOrigin: await seen(
          binding.fetch(to(302, "http://other.example/echo"), {
            headers: { authorization: "Bearer t" },
          }),
        ),
        cache: await seen(binding.fetch("http://x/echo", { cache: "no-store" })),
        patch: await seen(binding.fetch("http://x/echo", { method: "patch", body: "x" })),
      };
    }
    if (q.has("rpc"))
      out.rpc = await env.HOP.fail().then(
        () => "no error",
        (e) => [e?.constructor?.name, e?.name, e?.message, e?.remote ?? null],
      );
    return Response.json(out);
  },
};`;

/** A loaded Worker whose answer is gzipped already, made with `encodeBody: "manual"`. */
const LOADED_GZ = `export default {
  async fetch() {
    const gzipped = await new Response(
      new Blob(["hello from loader\\n"]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer();
    return new Response(gzipped, { encodeBody: "manual", headers: { "content-encoding": "gzip" } });
  },
};`;

/**
 * A loaded Worker reporting what its own Headers, Request and Response take: workerd's, by its
 * own date and flags (statewalker/cellb.dev#590), and whether it has nodejs_compat_v2's globals
 * (statewalker/cellb.dev#554).
 */
const LOADED_CLASSES = `import { ownGlobals } from "./own.js";
const tried = (f) => {
  try {
    return f();
  } catch (e) {
    return \`\${e?.constructor?.name}: \${e?.message}\`;
  }
};
export default {
  fetch() {
    return Response.json({
      headers: tried(() => new Headers({ "x-t": "\\u20ac" }).get("x-t")),
      requestHeader: tried(() => new Request("http://x/", { headers: { "x-t": "\\u20ac" } }).headers.get("x-t")),
      responseHeader: tried(() => new Response("x", { headers: { "x-t": "\\u20ac" } }).headers.get("x-t")),
      statusText: tried(() => new Response("x", { statusText: "\\u20ac" }).statusText),
      cache: tried(() => new Request("http://x/", { cache: "no-store" }).cache),
      noCache: tried(() => new Request("http://x/", { cache: "no-cache" }).cache),
      own: ownGlobals(),
      node: [typeof process, typeof Buffer, typeof global],
    });
  },
};`;

/** A module of loaded code with its own top-level Headers, Request, Response and fetch. */
const LOADED_OWN = `export class Response {
  static who = "own Response";
}
const Headers = "own Headers";
let Request = "own Request";
function fetch() {
  return "own fetch";
}
export const ownGlobals = () => [Response.who, Headers, Request, fetch()];`;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const encodedVia = (via) =>
      via === "loader"
        ? (i, init) =>
            env.LOADER.get("encoded", () => ({
              compatibilityDate: "2026-01-01",
              mainModule: "loaded.js",
              modules: { "loaded.js": LOADED_GZ },
            }))
              .getEntrypoint()
              .fetch(i, init)
        : (i, init) => ({ self: env.SELF, hop: env.HOP })[via].fetch(i, init);
    switch (url.pathname) {
      case "/encoded":
        return Response.json(await encodedAnswer(encodedVia(url.searchParams.get("via"))));
      case "/encoded-pass":
        // The answer itself, which the server sends on.
        return encodedVia(url.searchParams.get("via"))("http://x/gz-manual");
      case "/loader-classes": {
        const date = url.searchParams.get("date");
        const flags = url.searchParams.getAll("flag");
        return env.LOADER.get(`classes-${date}-${flags.join(",")}`, () => ({
          compatibilityDate: date,
          compatibilityFlags: flags,
          mainModule: "loaded.js",
          modules: { "loaded.js": LOADED_CLASSES, "own.js": LOADED_OWN },
        }))
          .getEntrypoint()
          .fetch("http://loaded/");
      }
      case "/loader-fetchers": {
        const date = url.searchParams.get("date");
        const flags = url.searchParams.getAll("flag");
        return env.LOADER.get(`fetchers-${date}-${flags.join(",")}`, () => ({
          compatibilityDate: date,
          compatibilityFlags: flags,
          mainModule: "loaded.js",
          modules: { "loaded.js": LOADED_FETCHERS },
          env: { HOP: env.HOP, SELF: env.SELF },
        }))
          .getEntrypoint()
          .fetch(`http://loaded/${url.search}`);
      }
      case "/run": {
        const binding = { self: env.SELF, hop: env.HOP }[url.searchParams.get("via")];
        return Response.json(await cases((i, init) => binding.fetch(i, init)));
      }
      case "/pass":
        // An incoming request passed on: its redirect mode is workerd's for incoming requests.
        return env.HOP.fetch(req);
      case "/loader": {
        const loaded = env.LOADER.get("redirects", () => ({
          compatibilityDate: "2026-01-01",
          mainModule: "loaded.js",
          modules: { "loaded.js": LOADED },
          env: { HOP: env.HOP, SELF: env.SELF },
        }));
        return loaded.getEntrypoint().fetch("http://loaded/");
      }
    }
    return far(req, "self");
  },
};
