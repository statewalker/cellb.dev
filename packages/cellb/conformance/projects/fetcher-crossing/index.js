// What crosses a Fetcher on workerd (`ctx.exports`, a Durable Object's stub, the assets binding),
// beside the redirects of fetcher-redirects: the request's AbortSignal (statewalker/cellb.dev#532's
// follow-ups), headers whose value is empty (kj drops those of the names it indexes), the framing
// of a request body (`content-length` or `transfer-encoding: chunked`, as the far side reads it),
// credentials in a URL, AbortSignal's own texts, and an answer made with `encodeBody: "manual"`
// (statewalker/cellb.dev#574).
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const encoder = new TextEncoder();

/**
 * The answers `/slow?held` holds, and the ends of `lateBody`, each until `/release` (or a
 * minute): a call its caller aborts while it waits never races a timer, however loaded the
 * machine is.
 */
const held = new Set();
const hold = () =>
  new Promise((resolve) => {
    const done = () => {
      clearTimeout(cap);
      held.delete(done);
      resolve();
    };
    const cap = setTimeout(done, 60_000);
    held.add(done);
  });

/** A body whose first chunk comes at once and whose end waits for `/release` (`hold`). */
function lateBody() {
  const { readable, writable } = new TransformStream();
  (async () => {
    const w = writable.getWriter();
    await w.write(encoder.encode("a"));
    await hold();
    await w.write(encoder.encode("b"));
    await w.close();
  })().catch(() => {}); // a caller that aborts cancels it
  return readable;
}

/** The far side of a Fetcher: `side` names it. */
async function far(req, side) {
  const url = new URL(req.url);
  switch (url.pathname) {
    case "/slow":
      if (url.searchParams.has("held")) await hold();
      else await sleep(Number(url.searchParams.get("ms") ?? 300));
      return new Response(`slow ${side}`);
    case "/release":
      for (const done of [...held]) done();
      return new Response("released");
    case "/to":
      return new Response("moved", {
        status: Number(url.searchParams.get("status")),
        headers: { location: url.searchParams.get("to") },
      });
    case "/late-body":
      return new Response(lateBody());
    case "/late-redirect":
      return new Response(lateBody(), { status: 302, headers: { location: "/slow?ms=5" } });
    case "/headers":
      return Response.json({ side, url: req.url, headers: [...req.headers] });
    case "/frame": {
      const nullBody = req.body === null;
      const bytes = new Uint8Array(await req.arrayBuffer());
      const cl = req.headers.get("content-length");
      return Response.json({
        method: req.method,
        nullBody,
        // A FormData body's length depends on its boundary: whether the header gives it.
        cl: url.searchParams.has("form") && cl === String(bytes.length) ? "<length>" : cl,
        te: req.headers.get("transfer-encoding"),
        length: url.searchParams.has("form") ? "<length>" : bytes.length,
      });
    }
    case "/answer":
      return new Response("answer", { headers: EMPTY_RESPONSE_HEADERS });
    case "/answer-length":
      return new Response("abc", { headers: { "content-length": "3" } });
    case "/answer-stream":
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(encoder.encode("str"));
            c.enqueue(encoder.encode("eam"));
            c.close();
          },
        }),
      );
    case "/creds":
      return Response.json({ side, url: req.url, authorization: req.headers.get("authorization") });
    case "/gz-manual": {
      // Bytes already gzipped, sent as they are; `x-gz-length` says how many.
      const gzipped = await new Response(
        new Blob([`hello from ${side}\n`]).stream().pipeThrough(new CompressionStream("gzip")),
      ).arrayBuffer();
      return new Response(gzipped, {
        encodeBody: "manual",
        headers: { "content-encoding": "gzip", "x-gz-length": String(gzipped.byteLength) },
      });
    }
    case "/gz-auto":
      // Text the far side's server compresses on its way (`encodeBody: "automatic"`).
      return new Response(`hello from ${side}, compressed on the way\n`, {
        headers: { "content-encoding": "gzip" },
      });
  }
  return new Response(`no route ${url.pathname}`, { status: 404 });
}

/**
 * Answers asked for as they are sent (`encodeResponseBody: "manual"`, statewalker/cellb.dev#608):
 * the bytes the far side sends, still encoded (whether they are gzip, what they decode to, and
 * for a manual answer whether they are the far side's own), and which requests ask so: an init's
 * member, a Request as the init, a clone; not a request made from one as its input (workerd's
 * constructor does not copy it from there), so not `fetch(request)`. Then the values workerd's
 * dictionary refuses, checked after its `cf` and before the method and redirect mode.
 */
async function asSentAnswers(send) {
  const describe = (e) => `${e?.constructor?.name}: ${e?.message}`;
  const seen = async (call) => {
    try {
      const r = await call();
      if (r.body === null) return { body: null, encoding: r.headers.get("content-encoding") };
      const bytes = new Uint8Array(await r.arrayBuffer());
      const gzip = bytes[0] === 0x1f && bytes[1] === 0x8b;
      const made = r.headers.get("x-gz-length");
      return {
        encoding: r.headers.get("content-encoding"),
        gzip,
        text: gzip
          ? await new Response(
              new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")),
            ).text()
          : new TextDecoder().decode(bytes),
        ...(made === null ? {} : { asMade: bytes.length === Number(made) }),
      };
    } catch (e) {
      return describe(e);
    }
  };
  const manual = { encodeResponseBody: "manual" };
  const request = () => new Request("http://x/gz-auto", manual);
  const out = {};
  out.manualAnswer = await seen(() => send("http://x/gz-manual", manual));
  out.compressedOnTheWay = await seen(() => send("http://x/gz-auto", manual));
  out.automatic = await seen(() => send("http://x/gz-auto", { encodeResponseBody: "automatic" }));
  out.byDefault = await seen(() => send("http://x/gz-auto"));
  out.requestAsInit = await seen(() => send("http://x/gz-auto", request()));
  out.cloneAsInit = await seen(() => send("http://x/gz-auto", request().clone()));
  out.requestAsInput = await seen(() => send(request()));
  out.copyOfInput = await seen(() => send(new Request(request(), { headers: { "x-a": "1" } })));
  out.inputThenInit = await seen(() => send(new Request("http://x/gz-auto"), manual));
  out.head = await seen(() => send("http://x/gz-auto", { ...manual, method: "HEAD" }));
  const values = {
    foo: "foo",
    upperCase: "Manual",
    empty: "",
    null: null,
    number: 1,
    symbol: Symbol("s"),
    object: { toString: () => "manual" },
  };
  out.values = {};
  for (const [name, value] of Object.entries(values))
    try {
      new Request("http://x/", { encodeResponseBody: value });
      out.values[name] = "taken";
    } catch (e) {
      out.values[name] = describe(e);
    }
  const order = {
    cf: { cf: { cacheControl: "no-store", cacheTtl: 5 } },
    method: { method: "not a method" },
    redirect: { redirect: "nowhere" },
  };
  out.order = {};
  for (const [name, init] of Object.entries(order))
    try {
      new Request("http://x/", { ...init, encodeResponseBody: "foo" });
      out.order[name] = "taken";
    } catch (e) {
      out.order[name] = describe(e);
    }
  out.fetchRefused = await seen(() => send("http://x/gz-auto", { encodeResponseBody: "foo" }));
  return out;
}

/**
 * A manual gzip answer through a Fetcher: read decoded, as workerd's caller reads an answer whose
 * `Content-Encoding` it knows; and read again once the response is copied without its encoding.
 */
async function encodedAnswers(send) {
  const r = await send("http://x/gz-manual");
  const copy = await send("http://x/gz-manual");
  const headers = new Headers(copy.headers);
  headers.delete("content-encoding");
  return {
    status: r.status,
    encoding: r.headers.get("content-encoding"),
    text: await r.text(),
    copied: await new Response(copy.body, { headers }).text(),
  };
}

/** Request headers with empty values: of names kj indexes in workerd, and of others. */
const EMPTY_REQUEST_HEADERS = [
  "accept",
  "accept-language",
  "authorization",
  "cache-control",
  "cf-ray",
  "content-type",
  "cookie",
  "date",
  "if-none-match",
  "origin",
  "pragma",
  "range",
  "referer",
  "user-agent",
  "x-empty",
  "x-forwarded-for",
].map((name) => [name, ""]);

/** Response headers with empty values: of names kj indexes in workerd, and of others. */
const EMPTY_RESPONSE_HEADERS = [
  ...[
    "accept-ranges",
    "access-control-allow-origin",
    "age",
    "allow",
    "cache-control",
    "cf-cache-status",
    "content-disposition",
    "content-language",
    "content-type",
    "etag",
    "expires",
    "last-modified",
    "link",
    "location",
    "retry-after",
    "server",
    "set-cookie",
    "vary",
    "www-authenticate",
    "x-empty",
  ].map((name) => [name, ""]),
  ["x-full", "1"],
];

/** Request bodies, as the far side reads their framing. */
const FRAMES = () => ({
  get: {},
  postNone: { method: "POST" },
  postEmpty: { method: "POST", body: "" },
  postText: { method: "POST", body: "abc" },
  postBytes: { method: "POST", body: new Uint8Array([1, 2, 3]) },
  postBuffer: { method: "POST", body: new ArrayBuffer(4) },
  postBlob: { method: "POST", body: new Blob(["blob"]) },
  postBlobEmpty: { method: "POST", body: new Blob([]) },
  postParams: { method: "POST", body: new URLSearchParams({ a: "1" }) },
  postStream: {
    method: "POST",
    body: new ReadableStream({
      start(c) {
        c.enqueue(encoder.encode("str"));
        c.enqueue(encoder.encode("eam"));
        c.close();
      },
    }),
  },
  postStreamEmpty: {
    method: "POST",
    body: new ReadableStream({
      start(c) {
        c.close();
      },
    }),
  },
  postLength: { method: "POST", body: "abc", headers: { "content-length": "3" } },
  postChunked: { method: "POST", body: "abc", headers: { "transfer-encoding": "chunked" } },
  putEmpty: { method: "PUT", body: "" },
});

const settled = async (p) => {
  try {
    return { ok: await p };
  } catch (e) {
    return describe(e);
  }
};

/** A thrown value as JSON can show it. */
function describe(e) {
  if (e === null || typeof e !== "object")
    return { type: typeof e, value: e === undefined ? "undefined" : e };
  return {
    type: "object",
    ctor: e.constructor?.name,
    name: e.name,
    message: e.message,
    code: e.code,
    error: e instanceof Error,
    dom: e instanceof DOMException,
    own: Object.keys(e),
    text: String(e),
    flags: [e.retryable, e.overloaded, e.remote],
  };
}

class MyError extends Error {
  constructor(message) {
    super(message);
    this.name = "MyError";
    this.extra = 1;
  }
}

/** The reasons a caller aborts with: none, a string, an object, errors, a number, null. */
const REASONS = {
  none: () => undefined,
  string: () => "why",
  object: () => ({ a: 1 }),
  error: () => new RangeError("boom"),
  dom: () => new DOMException("custom", "SyntaxError"),
  custom: () => new MyError("mine"),
  number: () => 42,
  nul: () => null,
};

const aborting = (c, reason) => (reason === undefined ? c.abort() : c.abort(reason));

/** How `send` rejects when the signal aborts: before the call, or while it waits. */
async function aborts(send, waits) {
  const out = {};
  for (const [name, make] of Object.entries(REASONS)) {
    const c = new AbortController();
    const reason = make();
    if (!waits) aborting(c, reason);
    else setTimeout(() => aborting(c, reason), 30);
    try {
      const res = await send("http://x/slow?held", { signal: c.signal });
      out[name] = { resolved: res.status, text: await res.text() };
    } catch (e) {
      out[name] = { same: e === c.signal.reason, ...describe(e) };
    }
  }
  return out;
}

/** The rejection of `p`, and whether it is `signal`'s reason itself. */
async function rejection(p, signal) {
  try {
    const res = await p;
    return { resolved: res.status, text: await res.text() };
  } catch (e) {
    return { same: e === signal.reason, ...describe(e) };
  }
}

/** A signal that aborts after `ms`, with `reason` (none: the default). */
function abortsAfter(ms, reason) {
  const c = new AbortController();
  setTimeout(() => aborting(c, reason), ms);
  return c.signal;
}

async function abortCases(send) {
  const out = { before: await aborts(send, false), waiting: await aborts(send, true) };
  const timeout = AbortSignal.timeout(30);
  out.timeoutWaiting = await rejection(send("http://x/slow?held", { signal: timeout }), timeout);
  const expired = AbortSignal.timeout(1);
  await sleep(20);
  out.timeoutBefore = await rejection(send("http://x/slow?ms=5", { signal: expired }), expired);
  const staticAbort = AbortSignal.abort();
  out.staticAbort = await rejection(send("http://x/slow?ms=5", { signal: staticAbort }), staticAbort);
  const inRequest = AbortSignal.abort("in request");
  out.requestSignal = await rejection(
    send(new Request("http://x/slow?ms=5", { signal: inRequest })),
    inRequest,
  );
  // Aborted while the second hop of a redirect waits.
  const hop = abortsAfter(40);
  out.secondHop = await rejection(
    send(`http://x/to?status=302&to=${encodeURIComponent("/slow?held")}`, { signal: hop }),
    hop,
  );
  const hopString = abortsAfter(40, "hop reason");
  out.secondHopString = await rejection(
    send(`http://x/to?status=302&to=${encodeURIComponent("/slow?held")}`, { signal: hopString }),
    hopString,
  );
  // Aborted while a redirect's body drains.
  const drain = abortsAfter(40);
  out.drain = await rejection(send("http://x/late-redirect", { signal: drain }), drain);
  const drainString = abortsAfter(40, "drain reason");
  out.drainString = await rejection(send("http://x/late-redirect", { signal: drainString }), drainString);
  // Aborted once the response came, before its body is read.
  for (const [name, path, reason] of [
    ["lateBody", "/late-body", undefined],
    ["lateBodyString", "/late-body", "late reason"],
    ["lateBodyError", "/late-body", new RangeError("late error")],
    ["readyBody", "/headers", undefined],
  ]) {
    const c = new AbortController();
    const res = await send(`http://x${path}`, { signal: c.signal });
    aborting(c, reason);
    try {
      out[name] = { read: (await res.text()).length };
    } catch (e) {
      out[name] = { same: e === c.signal.reason, ...describe(e) };
    }
  }
  // Never aborted, or aborted after the answer was read: no difference.
  const unused = new AbortController();
  out.control = await rejection(send("http://x/slow?ms=5", { signal: unused.signal }), unused.signal);
  const after = new AbortController();
  const read = await (await send("http://x/slow?ms=5", { signal: after.signal })).text();
  after.abort();
  out.abortAfterRead = read;
  await (await send("http://x/release")).text();
  return out;
}

async function assetAborts(env) {
  const out = {};
  for (const [name, make] of Object.entries(REASONS)) {
    const c = new AbortController();
    aborting(c, make());
    out[name] = await rejection(env.ASSETS.fetch("http://x/page.html", { signal: c.signal }), c.signal);
  }
  return out;
}

async function crossing(send) {
  const json = async (p) => (await p).json();
  const out = {};
  out.requestHeaders = await json(send("http://x/headers", { headers: EMPTY_REQUEST_HEADERS }));
  out.requestHeadersPost = await json(
    send("http://x/headers", { method: "POST", body: "x", headers: EMPTY_REQUEST_HEADERS }),
  );
  const answer = await send("http://x/answer");
  out.responseHeaders = [...answer.headers];
  const length = await send("http://x/answer-length");
  out.responseLength = [[...length.headers], await length.text()];
  const streamed = await send("http://x/answer-stream");
  out.responseStream = [[...streamed.headers], await streamed.text()];
  out.frames = {};
  for (const [name, init] of Object.entries(FRAMES()))
    out.frames[name] = await settled(json(send("http://x/frame", init)));
  const form = new FormData();
  form.append("a", "1");
  out.frames.postForm = await settled(
    json(send("http://x/frame?form", { method: "POST", body: form })),
  );
  out.frames.postRequest = await settled(
    json(send(new Request("http://x/frame", { method: "POST", body: "abc" }))),
  );
  // Credentials in the URL: the far side reads the URL without them, the caller's answer keeps them.
  const creds = async (input, init) => {
    const res = await send(input, init);
    return { url: res.url, redirected: res.redirected, far: await res.json() };
  };
  out.credentials = {
    plain: await settled(creds("http://u:p@x/creds")),
    user: await settled(creds("http://u@x/creds")),
    request: await settled(creds(new Request("http://u:p@x/creds"))),
    redirect: await settled(creds(`http://u:p@x/to?status=302&to=${encodeURIComponent("/creds")}`)),
    fragment: await settled(creds("http://u:p@x/creds#f")),
  };
  return out;
}

/**
 * Streams whose length workerd knows (a Blob's, a Response's made from a buffer): the far side
 * reads a `content-length` for them.
 */
/** Stream bodies whose length workerd knows, as they cross: `which`, a body's name, or both. */
async function lengths(send, which) {
  const json = async (p) => (await p).json();
  const bodies = {
    blobStream: () => new Blob(["blob"]).stream(),
    responseBody: () => new Response("xyz").body,
    // Every Blob's stream knows its length: a File's, a slice's, one a body read, an empty one's.
    fileStream: () => new File(["file"], "f.txt").stream(),
    sliceStream: () => new Blob(["abcdef"]).slice(1, 4).stream(),
    readBlobStream: async () => (await new Response("read").blob()).stream(),
    emptyBlobStream: () => new Blob([]).stream(),
  };
  const out = {};
  for (const [name, body] of Object.entries(bodies))
    if (!which || which === name)
      out[name] = await settled(json(send("http://x/frame", { method: "POST", body: await body() })));
  return out;
}

/** More reasons, as a Fetcher's call that waits rejects with them. */
const MORE_REASONS = {
  array: () => [1, 2],
  instance: () => new (class Thing {})(),
  nullProto: () => Object.create(null),
  date: () => new Date(0),
  boolean: () => true,
  bigint: () => 10n,
  emptyMessage: () => new RangeError(),
  emptyName: () => Object.assign(new Error("nameless"), { name: "" }),
  errorLike: () => ({ name: "RangeError", message: "plain" }),
  tagged: () => ({ [Symbol.toStringTag]: "Tagged" }),
  ownToString: () => ({ toString: () => "own" }),
  typeErrorText: () => "TypeError: tricky",
  typeError: () => new TypeError("typed"),
  aggregate: () => new AggregateError([], "agg"),
  syntax: () => new SyntaxError("syn"),
  uri: () => new URIError("uri"),
  evalError: () => new EvalError("ev"),
  reference: () => new ReferenceError("ref"),
  userAbort: () => new DOMException("user abort", "AbortError"),
  userTimeout: () => new DOMException("user timeout", "TimeoutError"),
  emptyDom: () => new DOMException(),
  retryable: () => Object.assign(new Error("r"), { retryable: true }),
  overloaded: () => Object.assign(new Error("o"), { overloaded: true }),
  retryableObject: () => ({ retryable: true }),
  defaultOfAnother: () => AbortSignal.abort().reason,
  longName: () => Object.assign(new Error("m"), { name: "Errors" }),
};

async function reasons(send) {
  const out = {};
  for (const [name, make] of Object.entries(MORE_REASONS)) {
    const reason = make();
    const signal = abortsAfter(30, reason);
    try {
      const res = await send("http://x/slow?held", { signal });
      out[name] = { resolved: res.status };
    } catch (e) {
      out[name] = { same: e === signal.reason, ...describe(e) };
    }
  }
  await (await send("http://x/release")).text();
  return out;
}

/** `Request` with credentials in its URL, as Worker code reads it. */
function credentialRequests() {
  const make = (f) => {
    try {
      return f();
    } catch (e) {
      return `${e?.constructor?.name}: ${e?.message}`;
    }
  };
  return {
    url: make(() => new Request("http://u:p@x/a").url),
    user: make(() => new Request("http://u@x/a").url),
    empty: make(() => new Request("http://:@x/a").url),
    urlObject: make(() => new Request(new URL("http://u:p@x/a")).url),
    copy: make(() => new Request(new Request("http://u:p@x/a")).url),
    copyInit: make(() => new Request(new Request("http://u:p@x/a"), { method: "POST", body: "b" }).url),
    clone: make(() => new Request("http://u:p@x/a").clone().url),
    other: make(() => new Request("http://y/", new Request("http://u:p@x/a")).url),
    fragment: make(() => new Request("http://u:p@x/a#f").url),
  };
}

/** AbortSignal's own reasons. */
async function texts() {
  const c = new AbortController();
  c.abort();
  const u = new AbortController();
  u.abort(undefined);
  const n = new AbortController();
  n.abort(null);
  const timeout = AbortSignal.timeout(1);
  await sleep(20);
  const thrown = (signal) => {
    try {
      signal.throwIfAborted();
      return "not thrown";
    } catch (e) {
      return { same: e === signal.reason, ...describe(e) };
    }
  };
  const any = AbortSignal.any([AbortSignal.abort()]);
  return {
    controller: describe(c.signal.reason),
    undefinedReason: describe(u.signal.reason),
    nullReason: describe(n.signal.reason),
    staticAbort: describe(AbortSignal.abort().reason),
    staticUndefined: describe(AbortSignal.abort(undefined).reason),
    timeout: describe(timeout.reason),
    any: describe(any.reason),
    throwIfAborted: thrown(c.signal),
    throwIfTimedOut: thrown(timeout),
    same: c.signal.reason === c.signal.reason,
  };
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

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const via = url.searchParams.get("via");
    const obj = env.OBJ.getByName("crossing");
    const send = {
      hop: (i, init) => ctx.exports.Hop.fetch(i, init),
      default: (i, init) => ctx.exports.default.fetch(i, init),
      object: (i, init) => obj.fetch(i, init),
    }[via];
    switch (url.pathname) {
      case "/case/abort":
        return Response.json(await abortCases(send));
      case "/case/abort-assets":
        return Response.json(await assetAborts(env));
      case "/case/cross":
        return Response.json(await crossing(send));
      case "/case/lengths":
        return Response.json(await lengths(send, url.searchParams.get("body")));
      case "/case/reasons":
        return Response.json(await reasons(send));
      case "/case/requests":
        return Response.json(credentialRequests());
      case "/case/texts":
        return Response.json(await texts());
      case "/case/encoded":
        return Response.json(await encodedAnswers(send));
      case "/case/encoded-pass":
        // The answer itself, which the server sends on.
        return send("http://x/gz-manual");
      case "/case/as-sent":
        return Response.json(await asSentAnswers(send));
    }
    return far(req, "default");
  },
};
