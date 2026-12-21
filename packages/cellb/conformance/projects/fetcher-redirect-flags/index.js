// A Fetcher's redirects under the compatibility flags that change them, as workerd serve gives
// them (statewalker/cellb.dev#532): `fetch_redirect_error` takes `redirect: "error"`, which
// refuses every redirect status; `retain_authorization_on_cross_origin_redirect` keeps
// `Authorization` on a redirect to another origin. `ctx.exports`' entrypoints, a Durable
// Object's stub and the assets binding (fetcher-redirects: the defaults).
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

/** The far side: `/to?status=&to=` answers that status (`to` its Location), else an echo. */
async function far(req, who) {
  const url = new URL(req.url);
  const q = url.searchParams;
  if (url.pathname === "/to") {
    const status = Number(q.get("status") ?? 302);
    const headers = { "x-who": who };
    if (q.has("to")) headers.location = q.get("to");
    const body = [204, 205, 304].includes(status) ? null : "a redirect's body";
    return new Response(body, { status, headers });
  }
  const body = req.body === null ? null : await req.text();
  const headers = [...req.headers].filter(([k]) => k !== "content-length" && k !== "transfer-encoding");
  return Response.json({
    who,
    method: req.method,
    url: req.url,
    redirect: req.redirect,
    body,
    headers: Object.fromEntries(headers),
  });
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
      url: r.url,
      redirected: r.redirected,
      location: r.headers.get("location"),
      body,
    };
  } catch (e) {
    return `${e?.constructor?.name}: ${e?.message}`;
  }
}

/** Every case through one Fetcher: `send(input, init)` is its fetch(). */
async function cases(send) {
  const to = (status, location) =>
    `http://x/to?status=${status}${location === undefined ? "" : `&to=${encodeURIComponent(location)}`}`;
  const out = {};
  for (const s of [301, 302, 303, 307, 308])
    out[`error${s}`] = await seen(send(to(s, "/echo"), { redirect: "error" }));
  for (const s of [300, 304, 200]) out[`error${s}`] = await seen(send(to(s, "/echo"), { redirect: "error" }));
  out.errorNoLocation = await seen(send(to(302), { redirect: "error" }));
  out.errorEcho = await seen(send("http://x/echo", { redirect: "error" }));
  out.errorPost = await seen(
    send(to(307, "/echo"), { method: "POST", body: "data", redirect: "error" }),
  );
  out.errorRequest = await seen(send(new Request(to(302, "/echo"), { redirect: "error" })));
  out.errorOverride = await seen(
    send(new Request(to(302, "/echo"), { redirect: "error" }), { redirect: "follow" }),
  );
  out.errorUpper = await seen(send(to(301, "/echo"), { redirect: "ERROR" }));
  out.bogus = await seen(send(to(301, "/echo"), { redirect: "bogus" }));
  out.manualUpper = await seen(send(to(301, "/echo"), { redirect: "MANUAL" }));
  out.follow = await seen(send(to(301, "/echo")));
  out.crossOrigin = await seen(
    send(to(302, "http://other.example/echo"), {
      headers: { authorization: "Bearer t", cookie: "c=1", "x-custom": "1" },
    }),
  );
  out.crossOrigin307 = await seen(
    send(to(307, "https://other.example/echo"), {
      method: "POST",
      body: "data",
      headers: { authorization: "Bearer t" },
    }),
  );
  out.sameOrigin = await seen(send(to(302, "/echo"), { headers: { authorization: "Bearer t" } }));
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

/** Request's `redirect` as Worker code reads and sets it under `fetch_redirect_error`. */
function requests() {
  const make = (init, input = "http://x/") => {
    try {
      return new Request(input, init).redirect;
    } catch (e) {
      return `${e?.constructor?.name}: ${e?.message}`;
    }
  };
  const error = () => new Request("http://x/", { redirect: "error" });
  return {
    error: make({ redirect: "error" }),
    upper: make({ redirect: "ERROR" }),
    mixed: make({ redirect: "Error" }),
    bogus: make({ redirect: "bogus" }),
    empty: make({ redirect: "" }),
    nul: make({ redirect: null }),
    manual: make({ redirect: "Manual" }),
    copy: make(undefined, error()),
    copyInit: make(error(), "http://y/"),
    copyOverride: make({ redirect: "manual" }, error()),
    clone: error().clone().redirect,
  };
}

async function assets(env) {
  const a = (path, init) => seen(env.ASSETS.fetch(`http://x${path}`, init));
  return {
    dir: await a("/dir"),
    dirError: await a("/dir", { redirect: "error" }),
    dirManual: await a("/dir", { redirect: "manual" }),
    fileError: await a("/dir/", { redirect: "error" }),
    missingError: await a("/missing", { redirect: "error" }),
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
      case "/requests":
        return Response.json(requests());
      case "/assets":
        return Response.json(await assets(env));
      default:
        return far(req, "default");
    }
  },
};
