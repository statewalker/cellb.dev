// Fetch header values and status texts hold any text on workerd (statewalker/cellb.dev#530):
// workerd keeps a header value as the UTF-8 of the text JavaScript set (kj::HttpHeaders) and gives
// that text back, and refuses only control characters in a status text. These probes run in the
// Worker; the scenario also records the bytes its responses carry.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

const outcome = (f) => {
  try {
    const v = f();
    return v === undefined ? { ok: "<undefined>" } : { ok: v };
  } catch (e) {
    return { error: `${e?.constructor?.name}: ${e?.message}` };
  }
};
const settled = async (f) => {
  try {
    return { ok: await f() };
  } catch (e) {
    return { error: `${e?.constructor?.name}: ${e?.message}` };
  }
};
/** A text's code points in hex: control characters and replacements show as they are. */
const codes = (s) => (s == null ? s : [...s].map((c) => c.codePointAt(0).toString(16)).join(" "));
const all = (h) => [...h];

function construct(req) {
  const o = {};
  o.headersText = outcome(() => new Headers({ "x-t": "€ 東京" }).get("x-t"));
  o.headersLatin1 = outcome(() => new Headers({ "x-t": "é" }).get("x-t"));
  o.headersPairs = outcome(() => new Headers([["x-t", "€"]]).get("x-t"));
  o.emoji = outcome(() => new Headers({ "x-t": "😀" }).get("x-t"));
  o.loneSurrogate = outcome(() => codes(new Headers({ "x-t": "a\uD800b" }).get("x-t")));
  o.bom = outcome(() => codes(new Headers({ "x-t": "\uFEFFx" }).get("x-t")));
  o.nel = outcome(() => codes(new Headers({ "x-t": "a\u0085b" }).get("x-t")));
  o.nbsp = outcome(() => codes(new Headers({ "x-t": "\u00a0a\u00a0" }).get("x-t")));
  o.number = outcome(() => new Headers({ "x-t": 12 }).get("x-t"));
  o.request = outcome(() => new Request("http://x/", { headers: { "x-t": "€" } }).headers.get("x-t"));
  o.requestLatin1 = outcome(() =>
    new Request("http://x/", { headers: { "x-t": "é" } }).headers.get("x-t"),
  );
  o.response = outcome(() => new Response("x", { headers: { "x-t": "€" } }).headers.get("x-t"));
  o.responseLatin1 = outcome(() =>
    new Response("x", { headers: { "x-t": "é" } }).headers.get("x-t"),
  );
  o.entries = outcome(() => all(new Headers({ b: "€", a: "é", C: "x" })));
  o.keys = outcome(() => [...new Headers({ b: "€", a: "é" }).keys()]);
  o.values = outcome(() => [...new Headers({ b: "€", a: "é" }).values()]);
  o.forEach = outcome(() => {
    const out = [];
    new Headers({ b: "€", a: "é" }).forEach((v, k, h) => out.push([k, v, h instanceof Headers]));
    return out;
  });
  o.append = outcome(() => {
    const h = new Headers();
    h.append("x", "€");
    h.append("x", "é");
    h.append("X", "東京");
    return [h.get("x"), all(h)];
  });
  o.set = outcome(() => {
    const h = new Headers({ x: "a" });
    h.set("x", "€");
    return [h.get("x"), h.has("x"), h.has("y")];
  });
  o.delete = outcome(() => {
    const h = new Headers({ x: "€", y: "é" });
    h.delete("x");
    return all(h);
  });
  o.setCookie = outcome(() => {
    const h = new Headers();
    h.append("set-cookie", "a=€");
    h.append("set-cookie", "b=é");
    h.append("set-cookie", "c=d");
    return { get: h.get("set-cookie"), list: h.getSetCookie(), entries: all(h) };
  });
  o.getAll = outcome(() => {
    const h = new Headers([
      ["set-cookie", "a=€"],
      ["set-cookie", "b=é"],
    ]);
    return [h.getAll("Set-Cookie"), outcome(() => h.getAll("x"))];
  });
  o.copyHeaders = outcome(() => {
    const a = new Headers({ x: "€", y: "é" });
    const b = new Headers(a);
    b.set("z", "東京");
    return { b: all(b), a: all(a) };
  });
  o.copyRecord = outcome(() =>
    all(new Headers(Object.fromEntries(new Headers({ x: "€", y: "é" })))),
  );
  o.copyPairs = outcome(() => all(new Headers([...new Headers({ x: "€", y: "é" })])));
  o.requestFromHeaders = outcome(() =>
    all(new Request("http://x/", { headers: new Headers({ x: "€" }) }).headers),
  );
  o.requestCopy = outcome(() => {
    const r = new Request("http://x/", { headers: { x: "€", y: "é" } });
    return {
      copy: all(new Request(r).headers),
      clone: all(r.clone().headers),
      init: all(new Request("http://y/", r).headers),
    };
  });
  o.requestCopyOverride = outcome(() => {
    const r = new Request("http://x/", { headers: { x: "€" } });
    return all(new Request(r, { headers: { y: "é" } }).headers);
  });
  o.responseCopy = outcome(() => {
    const r = new Response("x", { status: 400, statusText: "€ é", headers: { x: "€", y: "é" } });
    const c = new Response("y", r);
    return {
      status: c.status,
      statusText: c.statusText,
      headers: all(c.headers),
      clone: [r.clone().statusText, all(r.clone().headers)],
    };
  });
  o.responseJson = outcome(() => {
    const r = Response.json(
      { a: "€" },
      { status: 201, statusText: "€", headers: { x: "€", y: "é" } },
    );
    return { status: r.status, statusText: r.statusText, headers: all(r.headers) };
  });
  o.responseJsonHeaders = outcome(() =>
    all(Response.json({ a: 1 }, { headers: new Headers({ x: "€" }) }).headers),
  );
  o.redirect = outcome(() => {
    const r = Response.redirect("http://x/€?q=é", 301);
    return { status: r.status, statusText: r.statusText, headers: all(r.headers) };
  });
  o.error = outcome(() => {
    const r = Response.error();
    return { status: r.status, statusText: r.statusText, type: r.type, headers: all(r.headers) };
  });
  o.mutateResponseHeaders = outcome(() => {
    const r = new Response("x");
    r.headers.set("x", "€");
    r.headers.append("y", "é");
    return all(r.headers);
  });
  o.instanceofs = outcome(() => {
    const r = new Response("x", { headers: { a: "€" } });
    return [
      new Headers() instanceof Headers,
      r.headers instanceof Headers,
      req.headers instanceof Headers,
      r instanceof Response,
      req instanceof Request,
    ];
  });
  return o;
}

const STATUS_TEXTS = [
  ["euro", "€"],
  ["latin1", "é"],
  ["tab", "a\tb"],
  ["del", "a\x7fb"],
  ["ctl01", "a\x01b"],
  ["nul", "a\x00b"],
  ["lf", "a\nb"],
  ["cr", "a\rb"],
  ["space", " a "],
  ["lone", "a\uD800b"],
  ["emoji", "😀"],
  ["c1", "a\u0085b"],
  ["empty", ""],
];

function statusTexts() {
  const o = {};
  for (const [n, t] of STATUS_TEXTS)
    o[n] = outcome(() => codes(new Response("x", { status: 400, statusText: t }).statusText));
  o.nullBody = outcome(() => new Response(null, { status: 204, statusText: "€" }).statusText);
  o.clone = outcome(() => new Response("x", { statusText: "€" }).clone().statusText);
  o.defaults = outcome(() => [
    new Response("x").statusText,
    new Response("x", { status: 299 }).statusText,
    new Response("x", { status: 400 }).statusText,
  ]);
  o.number = outcome(() => new Response("x", { statusText: 12 }).statusText);
  return o;
}

// The names workerd refuses (CellB refuses names above U+007F too: docs/gaps.md).
const NAMES = [
  ["space", "a b"],
  ["colon", "a:b"],
  ["upper", "X-Up"],
  ["del", "a\x7fb"],
  ["ctl", "a\x01b"],
  ["nul", "a\x00b"],
];

function names() {
  const o = {};
  for (const [n, name] of NAMES)
    o[n] = {
      construct: outcome(() => all(new Headers({ [name]: "v" }))),
      append: outcome(() => {
        const h = new Headers();
        h.append(name, "v");
        return [h.get(name), h.has(name), all(h)];
      }),
      get: outcome(() => new Headers().get(name)),
      has: outcome(() => new Headers().has(name)),
      delete: outcome(() => new Headers().delete(name)),
      response: outcome(() => all(new Response("x", { headers: { [name]: "v" } }).headers)),
    };
  return o;
}

// The names workerd takes and no host's Headers can hold (statewalker/cellb.dev#531): above
// U+007F, or empty. Each name as code points, as iterating reads it back.
const WIDE_NAMES = [
  ["latin1", "\u00e9"],
  ["mixed", "a\u00e9"],
  ["wide", "\u20ac"],
  ["empty", ""],
];

const points = (h) => [...h].map(([k, v]) => [[...k].map((c) => c.codePointAt(0)), v]);

function wideNames() {
  const o = {};
  for (const [n, name] of WIDE_NAMES)
    o[n] = {
      construct: outcome(() => points(new Headers({ [name]: "v", b: "w" }))),
      found: outcome(() => {
        const h = new Headers({ [name]: "v" });
        return [h.get(name), h.has(name)];
      }),
      append: outcome(() => {
        const h = new Headers({ z: "1" });
        h.append(name, "v");
        h.append(name, "v2");
        return points(h);
      }),
      set: outcome(() => {
        const h = new Headers();
        h.set(name, "v");
        h.set(name, "v2");
        return points(h);
      }),
      deleted: outcome(() => {
        const h = new Headers({ [name]: "v" });
        h.delete(name);
        return points(h);
      }),
      get: outcome(() => new Headers().get(name)),
      response: outcome(() => points(new Response("x", { headers: { [name]: "v" } }).headers)),
    };
  return o;
}

const VALUES = [
  ["nul", "a\x00b"],
  ["cr", "a\rb"],
  ["lf", "a\nb"],
  ["crlf", "a\r\nb"],
  ["ctl01", "a\x01b"],
  ["del", "a\x7fb"],
  ["tab", "a\tb"],
  ["leading", "  a"],
  ["trailing", "a  "],
  ["tabs", "\ta\t"],
  ["crlfEdges", "\r\na\r\n"],
  ["onlySpace", "   "],
  ["empty", ""],
  ["vt", "\x0ba\x0c"],
  ["nbspEdges", "\u00a0a\u00a0"],
  ["textEdges", " € "],
];

function values() {
  const o = {};
  for (const [n, v] of VALUES)
    o[n] = {
      construct: outcome(() => codes(new Headers({ x: v }).get("x"))),
      set: outcome(() => {
        const h = new Headers();
        h.set("x", v);
        return codes(h.get("x"));
      }),
      response: outcome(() => codes(new Response("x", { headers: { x: v } }).headers.get("x"))),
    };
  return o;
}

/** The request's own `x-` headers as the Worker reads them, and through its copies. */
function echo(req) {
  const o = {};
  for (const [k, v] of req.headers) if (k.startsWith("x-")) o[k] = { v, codes: codes(v) };
  o.copied = outcome(() => new Headers(req.headers).get("x-text"));
  o.requestCopy = outcome(() => new Request(req).headers.get("x-text"));
  o.requestClone = outcome(() => req.clone().headers.get("x-text"));
  o.responseCopy = outcome(() => new Response("x", { headers: req.headers }).headers.get("x-text"));
  return o;
}

async function probe(req, env, ctx) {
  const url = new URL(req.url);
  switch (url.pathname) {
    case "/construct":
      return Response.json(construct(req));
    case "/status":
      return Response.json(statusTexts());
    case "/names":
      return Response.json(names());
    case "/wide-names":
      return Response.json(wideNames());
    case "/values":
      return Response.json(values());
    case "/echo":
      return Response.json(echo(req));
    // What the client receives: these headers' bytes are the UTF-8 of their text.
    case "/wire":
      return new Response("w", {
        status: 299,
        statusText: "€ é",
        headers: { "x-text": "€", "x-latin1": "é", "x-tokyo": "東京" },
      });
    // An incoming value's text, sent back: its bytes again, a replacement for a lone byte.
    case "/wire-copy":
      return new Response("w", { headers: { "x-in": req.headers.get("x-in") ?? "none" } });
    case "/wire-json":
      return Response.json({ a: 1 }, { headers: { "x-text": "€" }, statusText: "€" });
    // A service binding's (ctx.exports.Loop) and a Durable Object stub's fetch carry the texts.
    case "/binding": {
      const via =
        url.searchParams.get("via") === "do"
          ? env.ECHO.get(env.ECHO.idFromName("a"))
          : ctx.exports.Loop;
      return Response.json(
        await settled(async () => {
          const r = await via.fetch("http://self/wire", { headers: { "x-text": "€" } });
          const echoed = await via.fetch("http://self/echo", {
            headers: { "x-text": "€", "x-latin1": "é", "x-tokyo": "東京" },
          });
          return {
            status: r.status,
            statusText: r.statusText,
            headers: all(r.headers).filter(([k]) => k.startsWith("x-")),
            echo: await echoed.json(),
          };
        }),
      );
    }
  }
  return new Response("not found", { status: 404 });
}

export class Echo extends DurableObject {
  fetch(req) {
    return probe(req, this.env, this.ctx);
  }
}

export class Loop extends WorkerEntrypoint {
  fetch(req) {
    return probe(req, this.env, this.ctx);
  }
}

export default {
  async fetch(req, env, ctx) {
    try {
      return await probe(req, env, ctx);
    } catch (e) {
      return new Response(`threw ${e?.constructor?.name}: ${e?.message}`, { status: 500 });
    }
  },
};
