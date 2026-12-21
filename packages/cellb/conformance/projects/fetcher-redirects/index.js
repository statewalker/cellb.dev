// What a Fetcher's fetch() does with a redirect the other side answers, as workerd serve gives it
// (statewalker/cellb.dev#532): `ctx.exports`' entrypoints, a Durable Object's stub and the
// assets binding follow it as the request's `redirect` mode asks (fetcher-redirects-services: a
// service binding).
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

/**
 * The far side: `/to?status=&to=` answers that status (with `to` as its Location, if given),
 * `/chain?n=` redirects n times before it echoes, `/cf` echoes the request's `cf`, anything else
 * echoes what it received (its headers but the framing ones workerd's receiver adds).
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
  if (url.pathname === "/chain") {
    const n = Number(q.get("n"));
    if (n > 0) return new Response(null, { status: 302, headers: { location: `/chain?n=${n - 1}` } });
  }
  const body = req.body === null ? null : await req.text();
  const headers = [...req.headers].filter(([k]) => k !== "content-length" && k !== "transfer-encoding");
  return Response.json(
    { who, method: req.method, url: req.url, redirect: req.redirect, body, headers: Object.fromEntries(headers) },
    { headers: { "x-method": req.method } },
  );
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

export class Obj extends DurableObject {
  fetch(req) {
    return far(req, "object");
  }
}

export class Hop extends WorkerEntrypoint {
  fetch(req) {
    return far(req, "hop");
  }
}

/** Request's `redirect` as Worker code reads and sets it. */
function requests() {
  const make = (init, input = "http://x/") => {
    try {
      return new Request(input, init).redirect;
    } catch (e) {
      return `${e?.constructor?.name}: ${e?.message}`;
    }
  };
  const manual = () => new Request("http://x/", { redirect: "manual" });
  return {
    none: make({}),
    follow: make({ redirect: "follow" }),
    manual: make({ redirect: "manual" }),
    upper: make({ redirect: "MANUAL" }),
    mixed: make({ redirect: "FoLLoW" }),
    error: make({ redirect: "error" }),
    bogus: make({ redirect: "bogus" }),
    empty: make({ redirect: "" }),
    nul: make({ redirect: null }),
    number: make({ redirect: 1 }),
    undef: make({ redirect: undefined }),
    copy: make(undefined, manual()),
    copyInit: make(manual(), "http://y/"),
    copyOverride: make({ redirect: "follow" }, manual()),
    clone: manual().clone().redirect,
  };
}

async function assets(env) {
  const a = (path, init) => seen(env.ASSETS.fetch(`http://x${path}`, init));
  return {
    dir: await a("/dir"),
    dirManual: await a("/dir", { redirect: "manual" }),
    index: await a("/dir/index.html"),
    page: await a("/page.html"),
    pageManual: await a("/page.html", { redirect: "manual" }),
    postDir: await a("/dir", { method: "POST", body: "x" }),
    headDir: await a("/dir", { method: "HEAD" }),
    error: await a("/dir", { redirect: "error" }),
  };
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    switch (url.pathname) {
      case "/run": {
        const via = url.searchParams.get("via");
        const obj = env.OBJ.getByName("redirects");
        const send = {
          hop: (i, init) => ctx.exports.Hop.fetch(i, init),
          default: (i, init) => ctx.exports.default.fetch(i, init),
          object: (i, init) => obj.fetch(i, init),
        }[via];
        return Response.json(await cases(send));
      }
      case "/assets":
        return Response.json(await assets(env));
      case "/requests":
        return Response.json(requests());
      case "/incoming":
        return Response.json({ redirect: req.redirect });
      case "/pass":
        // An incoming request passed on: its redirect mode is workerd's for incoming requests.
        return ctx.exports.Hop.fetch(req);
      case "/pass-object":
        return env.OBJ.getByName("redirects").fetch(new Request("http://x/to?status=302&to=/echo", req));
    }
    return far(req, "default");
  },
};
