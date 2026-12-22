// The Cache API as `workerd serve` gives it (statewalker/cellb.dev#534): `caches.default` and
// `caches.open(name)` keep what `put()` stores, in the state directory's `cache/`.
// Each path runs one group of checks on keys of its own and answers what it saw.

const HOUR = { "Cache-Control": "max-age=3600" };
// Fixed dates: a response's Date and Expires are stored, and answered, as they were put.
const DATE = "Tue, 13 Sep 2022 12:00:00 GMT";
const MINUTE_LATER = "Tue, 13 Sep 2022 12:01:00 GMT";
const BEFORE = "Tue, 13 Sep 2022 11:43:20 GMT"; // 1000 s before DATE: fresh for 100 s

const describeError = (e) => ({ name: e?.name, message: e?.message, type: e?.constructor?.name });
/** What a call did: threw (synchronously), resolved or rejected. */
const settle = async (fn) => {
  let p;
  try {
    p = fn();
  } catch (e) {
    return { thrown: describeError(e) };
  }
  try {
    const v = await p;
    return { resolved: v === undefined ? "undefined" : v };
  } catch (e) {
    return { rejected: describeError(e) };
  }
};
const tryCall = (fn) => {
  try {
    fn();
    return "no error";
  } catch (e) {
    return describeError(e);
  }
};
/** A matched response, read. */
const describe = async (r) => {
  if (r === undefined) return "undefined";
  if (r === null) return "null";
  return {
    status: r.status,
    statusText: r.statusText,
    type: r.type,
    url: r.url,
    redirected: r.redirected,
    headers: [...r.headers],
    bodyNull: r.body === null,
    body: await r.text(),
  };
};
const statusOf = async (p) => (await p)?.status ?? "miss";
const textOf = async (p) => {
  const r = await p;
  return r ? await r.text() : "miss";
};
const withHeaders = (u, headers, method) => new Request(u, { headers, method });

const cases = {
  async basic(c, u) {
    const out = {};
    const put = new Response("body", { headers: { ...HOUR, "X-Key": "value" } });
    const pending = c.put(u, put);
    out.bodyUsedRightAfterPut = put.bodyUsed;
    out.put = await settle(() => pending);
    const r = await c.match(u);
    out.immutable = {
      set: tryCall(() => r.headers.set("x", "1")),
      append: tryCall(() => r.headers.append("x", "1")),
      delete: tryCall(() => r.headers.delete("x-key")),
    };
    const clone = r.clone();
    out.cloneImmutable = tryCall(() => clone.headers.set("x", "1"));
    out.clone = await describe(clone);
    out.ok = r.ok;
    out.bodyUsedBefore = r.bodyUsed;
    out.match = await describe(r);
    out.bodyUsedAfter = r.bodyUsed;
    out.shape = {
      cf: r.cf === undefined ? "undefined" : r.cf,
      webSocket: r.webSocket === undefined ? "undefined" : r.webSocket,
      bodyType: Object.prototype.toString.call(r.body),
      isResponse: r instanceof Response,
      proto: Object.getPrototypeOf(r) === Response.prototype,
    };
    // A second match: the entry is still there.
    out.again = await textOf(c.match(u));
    await c.put(`${u}/over`, new Response("one", { headers: HOUR }));
    await c.put(`${u}/over`, new Response("two", { headers: HOUR }));
    out.overwritten = await describe(await c.match(`${u}/over`));
    await c.put(`${u}/bin`, new Response(new Uint8Array([0, 1, 2, 255, 128]), { headers: HOUR }));
    const bin = await c.match(`${u}/bin`);
    out.binary = { headers: [...bin.headers], bytes: [...new Uint8Array(await bin.arrayBuffer())] };
    // A FormData body: workerd serializes it when the response is made, so it is put with its
    // length. Its boundary is the runtime's own, so only the shape is compared.
    const form = new FormData();
    form.append("a", "1");
    form.append("b", new Blob(["xyz"], { type: "text/plain" }), "b.txt");
    await c.put(`${u}/form`, new Response(form, { headers: HOUR }));
    const formMatch = await c.match(`${u}/form`);
    const formBytes = new Uint8Array(await formMatch.arrayBuffer());
    out.formData = {
      lengthKnown: formMatch.headers.has("content-length"),
      lengthIsBody: formMatch.headers.get("content-length") === String(formBytes.length),
      multipart: /^multipart\/form-data; boundary=/.test(formMatch.headers.get("content-type")),
    };
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      start(ctl) {
        ctl.enqueue(enc.encode("ab"));
        ctl.enqueue(enc.encode("cd"));
        ctl.close();
      },
    });
    out.stream = await settle(() => c.put(`${u}/stream`, new Response(stream, { headers: HOUR })));
    out.streamMatch = await describe(await c.match(`${u}/stream`));
    await c.put(`${u}/empty`, new Response(null, { headers: HOUR }));
    out.empty = await describe(await c.match(`${u}/empty`));
    await c.put(`${u}/emptyText`, new Response("", { headers: HOUR }));
    out.emptyText = await describe(await c.match(`${u}/emptyText`));
    await c.put(`${u}/204`, new Response(null, { status: 204, headers: HOUR }));
    out.noContent = await describe(await c.match(`${u}/204`));
    // A matched response put again.
    await c.put(`${u}/again`, await c.match(u));
    out.putMatched = await describe(await c.match(`${u}/again`));
    // Status texts: the default reason phrase, none, one of the code's own.
    const texts = {
      notFound: new Response("x", { status: 404, headers: HOUR }),
      empty: new Response("x", { statusText: "", headers: HOUR }),
      own: new Response("x", { statusText: "Fine", headers: HOUR }),
      ownNotFound: new Response("x", { status: 404, statusText: "Gone away", headers: HOUR }),
      redirect: new Response(null, { status: 301, headers: { ...HOUR, Location: "/x" } }),
      teapot: new Response("x", { status: 418, headers: HOUR }),
    };
    out.statusTexts = {};
    for (const [name, res] of Object.entries(texts)) {
      await c.put(`${u}/text/${name}`, res);
      out.statusTexts[name] = await describe(await c.match(`${u}/text/${name}`));
    }
    // Headers named twice, in any case, are one header.
    await c.put(
      `${u}/dup`,
      new Response("x", {
        headers: [
          ["X-B", "1"],
          ["x-a", "2"],
          ["x-b", "3"],
          ["Cache-Control", "max-age=60"],
          ["Content-Type", "text/html"],
          ["CF-Cache-Status", "DYNAMIC"],
          ["Age", "5"],
        ],
      }),
    );
    out.duplicateHeaders = await describe(await c.match(`${u}/dup`));
    return out;
  },

  async refusals(c, u) {
    const out = {};
    const used = new Response("x", { headers: HOUR });
    await used.text();
    const locked = new Response("x", { headers: HOUR });
    locked.body.getReader();
    const pair = new WebSocketPair();
    let n = 0;
    const failing = new ReadableStream({
      pull(ctl) {
        if (n++ === 0) ctl.enqueue(new TextEncoder().encode("ab"));
        else ctl.error(new RangeError("boom"));
      },
    });
    const calls = {
      post: () => [new Request(u, { method: "POST", body: "x" }), new Response("x", { headers: HOUR })],
      head: () => [new Request(u, { method: "HEAD" }), new Response("x", { headers: HOUR })],
      put: () => [new Request(u, { method: "PUT", body: "x" }), new Response("x", { headers: HOUR })],
      partial: () => [u, new Response("x", { status: 206, headers: HOUR })],
      varyStar: () => [u, new Response("x", { headers: { ...HOUR, Vary: "*" } })],
      varyListStar: () => [
        u,
        new Response("x", { headers: [["Cache-Control", "max-age=3600"], ["Vary", "Accept"], ["Vary", "*"]] }),
      ],
      varyStarInside: () => [u, new Response("x", { headers: { ...HOUR, Vary: "X-*-Y" } })],
      error: () => [u, Response.error()],
      used: () => [u, used],
      locked: () => [u, locked],
      webSocket: () => [`${u}/ws`, new Response(null, { status: 101, webSocket: pair[0] })],
      failingBody: () => [`${u}/failing`, new Response(failing, { headers: HOUR })],
      mailto: () => ["mailto:a@example.com", new Response("x", { headers: HOUR })],
      relative: () => ["/a", new Response("x", { headers: HOUR })],
      userinfo: () => ["https://user:pass@example.com/a", new Response("x", { headers: HOUR })],
      noResponse: () => [u],
      plainObject: () => [u, { status: 200 }],
      noArgs: () => [],
    };
    for (const [name, f] of Object.entries(calls)) {
      const args = f();
      const res = args[1];
      out[name] = await settle(() => c.put(...args));
      if (res instanceof Response) out[name].bodyUsed = res.bodyUsed;
    }
    out.failingBodyMatch = await describe(await c.match(`${u}/failing`));
    out.nothingStored = await describe(await c.match(u));
    // A 304 stores nothing, and leaves what was stored: its body is not even read.
    await c.put(`${u}/304`, new Response("old", { headers: HOUR }));
    const notModified = new Response(null, { status: 304, headers: HOUR });
    out.notModified = await settle(() => c.put(`${u}/304`, notModified));
    out.notModifiedBodyUsed = notModified.bodyUsed;
    out.notModifiedMatch = await describe(await c.match(`${u}/304`));
    out.notModifiedNew = await statusOf(c.match(`${u}/304new`));
    await settle(() => c.put(`${u}/304new`, new Response(null, { status: 304, headers: HOUR })));
    out.notModifiedNewAfter = await statusOf(c.match(`${u}/304new`));
    return out;
  },

  async storable(c, u) {
    const base = { Date: DATE, Expires: MINUTE_LATER };
    const variants = {
      plainExpires: [{}, 200],
      private: [{ "Cache-Control": "private" }, 200],
      privateQuoted: [{ "Cache-Control": 'private="x-a"' }, 200],
      noStore: [{ "Cache-Control": "no-store" }, 200],
      noStoreUpper: [{ "Cache-Control": "NO-STORE" }, 200],
      noCache: [{ "Cache-Control": "no-cache" }, 200],
      noCacheValued: [{ "Cache-Control": 'no-cache="set-cookie"' }, 200],
      proxyRevalidate: [{ "Cache-Control": "proxy-revalidate" }, 200],
      mustRevalidate: [{ "Cache-Control": "must-revalidate" }, 200],
      setCookie: [{ "Set-Cookie": "key=value" }, 200],
      privateSetCookie: [{ "Cache-Control": "private=set-cookie", "Set-Cookie": "key=value" }, 200],
      privateSetCookieKept: [
        { "Cache-Control": 'public, private="set-cookie", max-age=60', "Set-Cookie": "key=value" },
        200,
      ],
      privateSetCookieUpper: [{ "Cache-Control": "Private=Set-Cookie", "Set-Cookie": "k=v" }, 200],
      status500: [{}, 500],
      status404: [{}, 404],
      status410: [{}, 410],
      status302: [{ "Cache-Control": "max-age=60" }, 302],
      status302NoAge: [{ "Cache-Control": "public" }, 302],
      status307: [{ "Cache-Control": "max-age=60" }, 307],
      status201: [{ "Cache-Control": "max-age=60" }, 201],
      status299: [{ "Cache-Control": "max-age=60" }, 299],
      status501: [{}, 501],
      status503: [{ "Cache-Control": "max-age=60" }, 503],
      pragma: [{ Pragma: "no-cache" }, 200],
      pragmaWithCacheControl: [{ Pragma: "no-cache", "Cache-Control": "max-age=60" }, 200],
      maxAgeZero: [{ "Cache-Control": "max-age=0" }, 200],
      maxAgeText: [{ "Cache-Control": "max-age=abc" }, 200],
      maxAgeEmpty: [{ "Cache-Control": "max-age=" }, 200],
      maxAgeQuoted: [{ "Cache-Control": 'max-age="60"' }, 200],
      maxAgeSpaced: [{ "Cache-Control": " Max-Age = 60 , foo" }, 200],
      maxAgeNoCache: [{ "Cache-Control": "max-age=60, no-cache" }, 200],
      vary: [{ "Cache-Control": "max-age=60", Vary: "Accept-Encoding" }, 200],
      hopByHop: [
        {
          "Cache-Control": "max-age=60",
          Connection: "X-Hop",
          "X-Hop": "1",
          "Keep-Alive": "timeout=5",
          Upgrade: "foo",
          Trailer: "x",
          TE: "trailers",
          "Proxy-Authenticate": "x",
          "Proxy-Authorization": "y",
        },
        200,
      ],
      contentLength: [{ "Cache-Control": "max-age=60", "Content-Length": "10" }, 200],
      transferEncoding: [{ "Cache-Control": "max-age=60", "Transfer-Encoding": "chunked" }, 200],
    };
    const out = {};
    for (const [name, [h, status]] of Object.entries(variants)) {
      const key = `${u}/${name}`;
      const body = [204, 304].includes(status) ? null : "body";
      const put = await settle(() => c.put(key, new Response(body, { status, headers: { ...base, ...h } })));
      out[name] = { put, match: await describe(await c.match(key)) };
    }
    // Cache-Control twice: its first line is the one read.
    for (const [name, [values, cookie]] of Object.entries({
      twice: [["max-age=60", "no-store"], false],
      twiceNoStoreFirst: [["no-store", "max-age=60"], false],
      twicePrivateSetCookie: [["max-age=60", "private=set-cookie"], true],
      twicePrivateSetCookieFirst: [["private=set-cookie", "max-age=60"], true],
    })) {
      const key = `${u}/${name}`;
      const headers = new Headers(values.map((v) => ["Cache-Control", v]));
      if (cookie) headers.append("Set-Cookie", "k=v");
      await c.put(key, new Response("body", { headers }));
      out[name] = await describe(await c.match(key));
    }
    // Without Date and Expires: what the response's own headers give.
    const alone = {
      none: {},
      immutable: { "Cache-Control": "immutable" },
      public: { "Cache-Control": "public" },
      sMaxAge: { "Cache-Control": "s-maxage=60" },
      lastModified: { Date: DATE, "Last-Modified": BEFORE },
      lastModifiedAfterDate: { Date: BEFORE, "Last-Modified": DATE },
      expiresPast: { Expires: "Tue, 13 Sep 2022 11:00:00 GMT", Date: DATE },
      expiresZero: { Expires: "0", "Cache-Control": "public" },
      expiresInvalid: { Expires: "soon" },
      expiresImmutable: { Expires: MINUTE_LATER, Date: DATE, "Cache-Control": "immutable" },
      dateInvalid: { Date: "yesterday", "Cache-Control": "max-age=60" },
      age: { "Cache-Control": "max-age=60", Age: "30" },
      ageOver: { "Cache-Control": "max-age=60", Age: "60" },
      ageText: { "Cache-Control": "max-age=60", Age: "x" },
    };
    for (const [name, h] of Object.entries(alone)) {
      const key = `${u}/alone/${name}`;
      await c.put(key, new Response("body", { headers: h }));
      out[`alone ${name}`] = await describe(await c.match(key));
    }
    // A request with Authorization: stored only with public, s-maxage or must-revalidate.
    for (const [name, cc] of Object.entries({
      authorization: "max-age=60",
      authorizationPublic: "public, max-age=60",
      authorizationSMaxAge: "s-maxage=60",
      authorizationMustRevalidate: "must-revalidate, max-age=60",
    })) {
      const key = `${u}/${name}`;
      await c.put(withHeaders(key, { Authorization: "Bearer x" }), new Response("a", { headers: { "Cache-Control": cc } }));
      out[name] = await describe(await c.match(key));
    }
    // What a put without freshness, with max-age=0 or no-store does to what was stored.
    for (const [name, h] of Object.entries({
      zero: { "Cache-Control": "max-age=0" },
      noCache: { "Cache-Control": "no-cache" },
      noStore: { "Cache-Control": "no-store" },
      private: { "Cache-Control": "private" },
      unfresh: {},
      status500: null,
    })) {
      const key = `${u}/replace/${name}`;
      await c.put(key, new Response("kept", { headers: HOUR }));
      const res = h ? new Response("new", { headers: h }) : new Response("new", { status: 500, headers: HOUR });
      await c.put(key, res);
      out[`replace ${name}`] = await textOf(c.match(key));
    }
    return out;
  },

  async conditional(c, u) {
    await c.put(
      u,
      new Response("body", {
        headers: {
          ETag: '"thing"',
          "Last-Modified": "Tue, 13 Sep 2022 12:00:00 GMT",
          ...HOUR,
          "Content-Type": "text/plain",
        },
      }),
    );
    const m = async (h, method) => describe(await c.match(withHeaders(u, h, method), { ignoreMethod: true }));
    const out = {
      inm: await m({ "If-None-Match": '"thing"' }),
      inmWeak: await m({ "If-None-Match": '   W/"thing"  ' }),
      inmList: await m({ "If-None-Match": '"a", W/"thing"' }),
      inmOther: await m({ "If-None-Match": '"other"' }),
      inmUnquoted: await m({ "If-None-Match": "thing" }),
      inmEmpty: await m({ "If-None-Match": '""' }),
      inmStar: await m({ "If-None-Match": "*" }),
      ims: await m({ "If-Modified-Since": "Tue, 13 Sep 2022 13:00:00 GMT" }),
      imsEqual: await m({ "If-Modified-Since": "Tue, 13 Sep 2022 12:00:00 GMT" }),
      imsBefore: await m({ "If-Modified-Since": "Tue, 13 Sep 2022 11:00:00 GMT" }),
      imsInvalid: await m({ "If-Modified-Since": "13 Sep 2022 13:00:00 GMT" }),
      imsObsolete: await m({ "If-Modified-Since": "Tuesday, 13-Sep-22 13:00:00 GMT" }),
      imsAsctime: await m({ "If-Modified-Since": "Tue Sep 13 13:00:00 2022" }),
      inmOtherIms: await m({ "If-None-Match": '"other"', "If-Modified-Since": "Tue, 13 Sep 2022 13:00:00 GMT" }),
      head: await m({ "If-None-Match": '"thing"' }, "HEAD"),
    };
    // No ETag: If-None-Match never matches, even `*`.
    await c.put(`${u}/no-etag`, new Response("body", { headers: HOUR }));
    out.noEtagStar = await describe(await c.match(withHeaders(`${u}/no-etag`, { "If-None-Match": "*" })));
    await c.put(`${u}/weak`, new Response("body", { headers: { ...HOUR, ETag: 'W/"w"' } }));
    out.weakStrong = await describe(await c.match(withHeaders(`${u}/weak`, { "If-None-Match": '"w"' })));
    return out;
  },

  async ranges(c, u) {
    await c.put(u, new Response("0123456789", { headers: { "Content-Type": "text/plain", ETag: '"e"', ...HOUR } }));
    const m = async (range, more = {}) => describe(await c.match(withHeaders(u, { Range: range, ...more })));
    const out = {
      single: await m("bytes=2-4"),
      suffix: await m("bytes=-3"),
      open: await m("bytes=5-"),
      multi: await m("bytes=1-3,5-6"),
      overlapping: await m("bytes=1-5,3-7"),
      unsatisfiable: await m("bytes=15-"),
      wholeSuffix: await m("bytes=-10"),
      longSuffix: await m("bytes=-20"),
      zeroSuffix: await m("bytes=-0"),
      zeroSuffixAndOne: await m("bytes=-0,2-2"),
      otherUnit: await m("items=0-1"),
      noEquals: await m("bytes"),
      empty: await m("bytes="),
      spaces: await m(" BYTES = 1-2"),
      partSpaces: await m("bytes= 1 - 2 , 4-4"),
      noDash: await m("bytes=1"),
      nonDigit: await m("bytes=abc"),
      plusSign: await m("bytes=+1-2"),
      reversed: await m("bytes=5-2"),
      endBeyond: await m("bytes=8-20"),
      startAtEnd: await m("bytes=10-"),
      emptyBoth: await m("bytes=-"),
      oneOfTwoBad: await m("bytes=1-2,x"),
      trailingComma: await m("bytes=1-2,"),
      withIfNoneMatch: await m("bytes=1-2", { "If-None-Match": '"e"' }),
      unsatisfiableWithIfNoneMatch: await m("bytes=50-", { "If-None-Match": '"e"' }),
      withIfRange: await m("bytes=1-2", { "If-Range": '"other"' }),
    };
    await c.put(`${u}/no-type`, new Response(new Uint8Array([48, 49, 50, 51]), { headers: HOUR }));
    out.multiWithoutType = await describe(await c.match(withHeaders(`${u}/no-type`, { Range: "bytes=0-0,2-3" })));
    await c.put(`${u}/empty`, new Response("", { headers: HOUR }));
    out.ofEmpty = await describe(await c.match(withHeaders(`${u}/empty`, { Range: "bytes=0-" })));
    out.suffixOfEmpty = await describe(await c.match(withHeaders(`${u}/empty`, { Range: "bytes=-1" })));
    return out;
  },

  async methods(c, u) {
    await c.put(u, new Response("body", { headers: HOUR }));
    const post = () => new Request(u, { method: "POST", body: "x" });
    return {
      matchPost: await describe(await c.match(post())),
      matchHead: await describe(await c.match(new Request(u, { method: "HEAD" }))),
      matchPostIgnore: await describe(await c.match(post(), { ignoreMethod: true })),
      matchHeadIgnore: await describe(await c.match(new Request(u, { method: "HEAD" }), { ignoreMethod: true })),
      // ignoreMethod is read as a boolean.
      matchPostTruthy: await statusOf(c.match(post(), { ignoreMethod: "yes" })),
      matchPostFalsy: await statusOf(c.match(post(), { ignoreMethod: 0 })),
      deletePost: await c.delete(post()),
      deleteHead: await c.delete(new Request(u, { method: "HEAD" })),
      stillThere: await statusOf(c.match(u)),
      deletePostIgnore: await c.delete(post(), { ignoreMethod: true }),
      gone: await statusOf(c.match(u)),
      deleteAgain: await c.delete(u),
      deleteNever: await c.delete(`${u}/never`),
    };
  },

  async options(c, u) {
    await c.put(u, new Response("x", { headers: HOUR }));
    const out = {};
    const tries = {
      ignoreSearch: () => c.match(u, { ignoreSearch: true }),
      ignoreSearchFalse: () => c.match(u, { ignoreSearch: false }),
      ignoreSearchNull: () => c.match(u, { ignoreSearch: null }),
      ignoreSearchUndefined: async () => (await c.match(u, { ignoreSearch: undefined }))?.status,
      ignoreVary: () => c.match(u, { ignoreVary: true }),
      cacheName: () => c.delete(u, { cacheName: "x" }),
      both: () => c.match(u, { ignoreVary: true, ignoreSearch: true }),
      optionsNull: async () => (await c.match(u, null))?.status,
      optionsUndefined: async () => (await c.match(u, undefined))?.status,
      optionsArray: async () => (await c.match(u, []))?.status,
      optionsFunction: async () => (await c.match(u, () => {}))?.status,
      optionsString: () => c.match(u, "x"),
      optionsNumber: () => c.delete(u, 1),
      optionsBeforeRequest: () => c.match(undefined, { ignoreSearch: true }),
      optionsBeforeRelative: () => c.match("/rel", { ignoreSearch: true }),
      stringOptionsBeforeRequest: () => c.match(undefined, "x"),
      noArgsBeforeOptions: () => c.match(),
    };
    for (const [name, f] of Object.entries(tries)) out[name] = await settle(f);
    return out;
  },

  async keys(c, u) {
    await c.put(`${u}?q=1#frag`, new Response("frag", { headers: HOUR }));
    await c.put(new Request(`${u}/k`, { cf: { cacheKey: "custom" } }), new Response("ck", { headers: HOUR }));
    await c.put(new Request(`${u}/empty-key`, { cf: { cacheKey: "" } }), new Response("empty-key", { headers: HOUR }));
    await c.put(new Request(`${u}/number-key`, { cf: { cacheKey: 5 } }), new Response("number-key", { headers: HOUR }));
    await c.put(new URL(`${u}/url`), new Response("url", { headers: HOUR }));
    await c.put(`${u}/Case`, new Response("case", { headers: HOUR }));
    await c.put("HTTPS://EXAMPLE.COM/keys/host", new Response("host", { headers: HOUR }));
    await c.put(`${u}/dots/../dotted`, new Response("dotted", { headers: HOUR }));
    await c.put(`${u}/sp ace`, new Response("space", { headers: HOUR }));
    await c.put(`${u}/default-port`, new Response("port", { headers: HOUR }));
    const out = {
      exact: await textOf(c.match(`${u}?q=1#frag`)),
      otherFragment: await textOf(c.match(`${u}?q=1#other`)),
      noFragment: await textOf(c.match(`${u}?q=1`)),
      noQuery: await textOf(c.match(u)),
      requestWithFragment: await textOf(c.match(new Request(`${u}?q=1#frag`))),
      cacheKeyElsewhere: await textOf(c.match(new Request(`${u}/other`, { cf: { cacheKey: "custom" } }))),
      cacheKeyUrl: await textOf(c.match(`${u}/k`)),
      cacheKeyAsUrl: await settle(() => c.match("custom")),
      emptyKeyByUrl: await textOf(c.match(`${u}/empty-key`)),
      numberKeyByUrl: await textOf(c.match(`${u}/number-key`)),
      byUrlObject: await textOf(c.match(new URL(`${u}/url`))),
      byUrlString: await textOf(c.match(`${u}/url`)),
      pathCase: await textOf(c.match(`${u}/case`)),
      hostCase: await textOf(c.match(`${u}/host`)),
      dotted: await textOf(c.match(`${u}/dotted`)),
      space: await textOf(c.match(`${u}/sp%20ace`)),
      explicitPort: await textOf(c.match("https://example.com:443/keys/default-port")),
    };
    // Which keys a cache takes: a URL with `scheme://`, and no user info.
    const keys = [
      "file:///x",
      "foo://bar/",
      "foo:bar",
      "http://[::1]/",
      "http://a/%zz",
      "http://a/\u00e4",
      "ws://a/",
      "http://a/#a b",
      "http://user@a/",
      "http://:@a/",
      "https://a/?q=\u00e4",
      "about:blank",
      "data:text/plain,x",
      "blob:https://a/x",
      "http://a:8080/",
      "http://1.2.3.4/",
      "http://a_b/",
      "http://a/|",
      "http://a/{}",
      "http://a/^",
      "https://xn--caf-dma.example/",
      "https://café.example/",
    ];
    out.validity = {};
    for (const k of keys)
      out.validity[k] = await settle(async () => {
        await c.put(k, new Response("x", { headers: HOUR }));
        return await statusOf(c.match(k));
      });
    return out;
  },

  async named(c, u) {
    const one = await caches.open("one");
    const two = await caches.open("two");
    const empty = await caches.open("");
    const named = await caches.open("default");
    await caches.default.put(u, new Response("d", { headers: HOUR }));
    await one.put(u, new Response("1", { headers: HOUR }));
    await named.put(`${u}/named`, new Response("named default", { headers: HOUR }));
    const out = {
      default: await textOf(caches.default.match(u)),
      one: await textOf(one.match(u)),
      oneAgain: await textOf((await caches.open("one")).match(u)),
      two: await textOf(two.match(u)),
      empty: await textOf(empty.match(u)),
      namedDefault: await textOf(named.match(`${u}/named`)),
      defaultNotNamed: await textOf(caches.default.match(`${u}/named`)),
      sameObject: (await caches.open("x")) === (await caches.open("x")),
      defaultSame: caches.default === caches.default,
      emptyIsDefault: empty === caches.default,
      tooLong: await settle(() => caches.open("a".repeat(1024))),
      tooLongUtf8: await settle(() => caches.open("\u00e9".repeat(512))),
      longest: await settle(async () => typeof (await caches.open("a".repeat(1023)))),
      noArgs: await settle(() => caches.open()),
      openNull: await settle(async () => typeof (await caches.open(null))),
      openUndefined: await settle(async () => typeof (await caches.open(undefined))),
      openNumber: await settle(async () => typeof (await caches.open(123))),
      openObject: await settle(async () => typeof (await caches.open({}))),
      openSymbol: await settle(async () => typeof (await caches.open(Symbol("x")))),
    };
    // Names are compared as text: null is "null", undefined is "undefined".
    await (await caches.open("null")).put(`${u}/null`, new Response("null", { headers: HOUR }));
    out.nullName = await textOf((await caches.open(null)).match(`${u}/null`));
    await (await caches.open("undefined")).put(`${u}/undefined`, new Response("undefined", { headers: HOUR }));
    out.undefinedName = await textOf((await caches.open(undefined)).match(`${u}/undefined`));
    // Names that URI-encode, and one that decodes.
    for (const name of ["caf\u00e9 %41", "%41", "A", "\ud800", "a/b", "\u{1f600}"]) {
      const body = JSON.stringify(name).replace(/[^\x20-\x7e]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
      await (await caches.open(name)).put(`${u}/enc`, new Response(body, { headers: HOUR }));
    }
    out.encoded = {};
    for (const name of ["caf\u00e9 %41", "%41", "A", "\ud800", "a/b", "\u{1f600}", "\ufffd"])
      out.encoded[JSON.stringify(name)] = await textOf((await caches.open(name)).match(`${u}/enc`));
    out.deleteOne = await one.delete(u);
    out.deleteTwo = await two.delete(u);
    out.deleteDefault = await caches.default.delete(u);
    out.deleteDefaultAgain = await caches.default.delete(u);
    return out;
  },

  async args(c, u) {
    const out = {};
    const R = () => new Response("x", { headers: HOUR });
    const tries = {
      putObject: () => c.put({}, R()),
      putNumber: () => c.put(123, R()),
      putNull: () => c.put(null, R()),
      putUndefined: () => c.put(undefined, R()),
      putOneArg: () => c.put(u),
      putUndefinedResponse: () => c.put(u, undefined),
      putNullResponse: () => c.put(u, null),
      putStringResponse: () => c.put(undefined, "x"),
      putNoArgs: () => c.put(),
      matchObject: () => c.match({}),
      matchNull: () => c.match(null),
      matchNumber: () => c.match(123),
      matchUndefined: () => c.match(undefined),
      matchNoArgs: () => c.match(),
      matchSymbol: () => c.match(Symbol("s")),
      matchRelative: () => c.match("/a"),
      matchMailto: () => c.match("mailto:a@example.com"),
      deleteUndefined: () => c.delete(undefined),
      deleteNoArgs: () => c.delete(),
      deleteRelative: () => c.delete("/a"),
      deleteMailto: () => c.delete("mailto:a@example.com"),
      deletePostMailto: () => c.delete(new Request("mailto:a@example.com", { method: "POST" })),
      putErrorRelative: () => c.put("/rel", Response.error()),
      putErrorPost: () => c.put(new Request(u, { method: "POST" }), Response.error()),
      putUsedPost: () => {
        const r = R();
        r.text();
        return c.put(new Request(u, { method: "POST" }), r);
      },
      putUsedPartial: () => {
        const r = new Response("x", { status: 206 });
        r.text();
        return c.put(u, r);
      },
      putUsedVary: () => {
        const r = new Response("x", { headers: { Vary: "*" } });
        r.text();
        return c.put(u, r);
      },
      putUsedRelative: () => {
        const r = R();
        r.text();
        return c.put("/rel", r);
      },
      putUsedMailto: () => {
        const r = R();
        r.text();
        return c.put("mailto:x@y", r);
      },
      putWrongThis: () => c.put.call({}, u, R()),
      matchWrongThis: () => c.match.call({}, u),
      deleteWrongThis: () => c.delete.call(caches, u),
      openWrongThis: () => caches.open.call({}, "x"),
      openSync: () => {
        const p = caches.open();
        p.catch(() => {});
        return p instanceof Promise ? "promise" : typeof p;
      },
    };
    for (const [name, f] of Object.entries(tries)) out[name] = await settle(f);
    await c.put(new URL(`${u}/url`), R());
    out.matchUrl = await statusOf(c.match(new URL(`${u}/url`)));
    return out;
  },

  async shape(c) {
    const d = (o, k) => {
      const x = Object.getOwnPropertyDescriptor(o, k);
      return x && { writable: x.writable, enumerable: x.enumerable, configurable: x.configurable, get: typeof x.get, value: typeof x.value };
    };
    const forIn = (o) => {
      const k = [];
      for (const x in o) k.push(x);
      return k;
    };
    const unimplemented = {
      "CacheStorage.match": () => caches.match("https://example.com/"),
      "CacheStorage.has": () => caches.has("x"),
      "CacheStorage.delete": () => caches.delete("x"),
      "CacheStorage.keys": () => caches.keys(),
      "Cache.add": () => c.add("https://example.com/"),
      "Cache.addAll": () => c.addAll(["https://example.com/"]),
      "Cache.matchAll": () => c.matchAll(),
      "Cache.keys": () => c.keys(),
      "Cache.add no args": () => c.add(),
    };
    const out = {
      caches: Object.prototype.toString.call(caches),
      cache: Object.prototype.toString.call(c),
      cacheConstructor: c.constructor.name,
      cachesConstructor: caches.constructor.name,
      cacheProto: Object.getOwnPropertyNames(Object.getPrototypeOf(c)),
      cachesProto: Object.getOwnPropertyNames(Object.getPrototypeOf(caches)),
      cacheGlobal: typeof Cache,
      cacheStorageGlobal: typeof CacheStorage,
      newCache: tryCall(() => new Cache()),
      callCache: tryCall(() => Cache()),
      newCacheStorage: tryCall(() => new CacheStorage()),
      instances: [c instanceof Cache, caches instanceof CacheStorage, c.constructor === Cache],
      defaultOwn: d(caches, "default"),
      defaultOnProto: d(Object.getPrototypeOf(caches), "default"),
      cachesKeys: Reflect.ownKeys(caches).map(String),
      cacheKeys: Reflect.ownKeys(c).map(String),
      match: d(Cache.prototype, "match"),
      open: d(CacheStorage.prototype, "open"),
      tag: d(Cache.prototype, Symbol.toStringTag),
      tagValue: [Cache.prototype[Symbol.toStringTag], CacheStorage.prototype[Symbol.toStringTag]],
      lengths: [c.match.length, c.put.length, c.delete.length, caches.open.length, c.add.length, Cache.length],
      names: [c.match.name, c.put.name, c.delete.name, caches.open.name, c.matchAll.name],
      forInCache: forIn(c),
      forInCaches: forIn(caches),
      json: JSON.stringify(caches),
      defaultAssign: tryCall(() => {
        "use strict";
        caches.default = 1;
      }),
    };
    out.unimplemented = {};
    for (const [n, f] of Object.entries(unimplemented)) out.unimplemented[n] = await settle(f);
    return out;
  },

  async encoding(c, u) {
    const out = {};
    const put = async (name, headers, body = "hello encoding", init = {}) => {
      const key = `${u}/${name}`;
      out[`${name} put`] = await settle(() =>
        c.put(key, new Response(body, { headers: { ...HOUR, ...headers }, ...init })),
      );
      out[name] = await settle(async () => describe(await c.match(key)));
    };
    // Compressed with gzip when stored (the size is the compressed one), decompressed when matched.
    await put("gzip", { "Content-Encoding": "gzip" });
    await put("gzipLonger", { "Content-Encoding": "gzip" }, "a".repeat(1000) + "b".repeat(1000));
    // Only `gzip` and `br`, exactly, are encodings a body is compressed with.
    await put("gzipUpper", { "Content-Encoding": "GZIP" });
    await put("gzipList", { "Content-Encoding": "gzip, identity" });
    await put("deflate", { "Content-Encoding": "deflate" });
    await put("identity", { "Content-Encoding": "identity" });
    // A body sent as it is, compressed by the code itself.
    const compressed = new Uint8Array(
      await new Response(
        new Response("hello manual").body.pipeThrough(new CompressionStream("gzip")),
      ).arrayBuffer(),
    );
    out.compressedLength = compressed.length;
    await put("manual", { "Content-Encoding": "gzip" }, compressed, { encodeBody: "manual" });
    // A matched response stays compressed when it is put again.
    await settle(async () => c.put(`${u}/gzipAgain`, await c.match(`${u}/gzip`)));
    out.gzipAgain = await settle(async () => describe(await c.match(`${u}/gzipAgain`)));
    return out;
  },

  // A text body with a lone surrogate is stored as the bytes its Response holds: the surrogate as
  // its own three bytes (WTF-8), as workerd writes it (statewalker/cellb.dev#568).
  async "text-bytes"(c, u) {
    const hex = (b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join(" ");
    const out = {};
    for (const [name, body] of Object.entries({ high: "a\ud800b", low: "\udc00", pair: "\ud83d\ude00" })) {
      const key = `${u}/${name}`;
      out[`${name} put`] = await settle(() => c.put(key, new Response(body, { headers: HOUR })));
      const r = await c.match(key);
      out[name] = r
        ? {
            length: r.headers.get("content-length"),
            type: r.headers.get("content-type"),
            hex: hex(await r.arrayBuffer()),
          }
        : "miss";
    }
    return out;
  },

  // A body's stream is put as workerd's pump reads it (statewalker/cellb.dev#589): a buffer as
  // its bytes, a string as its UTF-8, a value neither bytes nor text failing the put.
  async chunks(c, u) {
    const enc = new TextEncoder();
    const hex = (b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join(" ");
    const stream = (chunks) =>
      new ReadableStream({
        start(ctl) {
          for (const chunk of chunks) ctl.enqueue(chunk);
          ctl.close();
        },
      });
    const kinds = {
      strings: [enc.encode("ab"), "c\ud800d"],
      buffers: [new Uint16Array([0x6261]).buffer, new DataView(enc.encode("cd").buffer)],
      numberMid: [enc.encode("ab"), 5],
    };
    const out = {};
    for (const [name, chunks] of Object.entries(kinds)) {
      const key = `${u}/${name}`;
      out[`${name} put`] = await settle(() =>
        c.put(key, new Response(stream(chunks), { headers: HOUR })),
      );
      const r = await c.match(key);
      out[name] = r ? hex(await r.arrayBuffer()) : "miss";
    }
    return out;
  },

  // A body of no bytes is stored as none, which then does not decompress.
  async "encoding-empty"(c, u) {
    const out = {};
    for (const [name, body] of Object.entries({ gzipEmpty: "", gzipNull: null })) {
      const key = `${u}/${name}`;
      const headers = { ...HOUR, "Content-Encoding": "gzip" };
      out[`${name} put`] = await settle(() => c.put(key, new Response(body, { headers })));
      out[name] = await settle(async () => describe(await c.match(key)));
    }
    return out;
  },

  async brotli(c, u) {
    const key = `${u}/br`;
    const res = new Response("hello brotli ".repeat(20), { headers: { ...HOUR, "Content-Encoding": "br" } });
    return {
      put: await settle(() => c.put(key, res)),
      match: await settle(async () => describe(await c.match(key))),
    };
  },

  async limits(c, u) {
    // An entry's head (its expiry line, status line and headers) holds at most 1 MiB.
    // Here: "<13 digits>\r\n" + "HTTP/1.1 200 OK\r\n" + "content-length: 1\r\n" +
    // "content-type: text/plain;charset=UTF-8\r\n" + "cache-control: max-age=3600\r\n" +
    // "x-big: <value>\r\n" + "\r\n".
    const fixed = 15 + 17 + 19 + 40 + 29 + 9 + 2;
    const out = {};
    for (const [name, size] of Object.entries({ fits: 1048576 - fixed, over: 1048577 - fixed })) {
      out[`${name} put`] = await settle(() => c.put(`${u}/${name}`, new Response("x", { headers: { ...HOUR, "X-Big": "v".repeat(size) } })));
      const r = await c.match(`${u}/${name}`);
      out[name] = r ? { status: r.status, size: r.headers.get("x-big").length } : "miss";
    }
    const big = new Uint8Array(3 * 1024 * 1024).fill(97);
    await c.put(`${u}/big`, new Response(big, { headers: HOUR }));
    const r = await c.match(`${u}/big`);
    out.big = r ? { length: r.headers.get("content-length"), read: (await r.arrayBuffer()).byteLength } : "miss";
    const ranged = await c.match(withHeaders(`${u}/big`, { Range: "bytes=3145720-" }));
    out.bigRange = { status: ranged.status, range: ranged.headers.get("content-range"), body: await ranged.text() };
    return out;
  },

  async "expiry-put"(c, u) {
    const now = Date.now();
    const at = (ms) => new Date(now + ms).toUTCString();
    const puts = {
      maxAge: { "Cache-Control": "max-age=2" },
      sMaxAge: { "Cache-Control": "s-maxage=2, max-age=100" },
      age: { "Cache-Control": "max-age=4", Age: "2" },
      expires: { Date: at(0), Expires: at(2000) },
      heuristic: { Date: at(0), "Last-Modified": at(-20000) },
      staleWhileRevalidate: { "Cache-Control": "max-age=2, stale-while-revalidate=60" },
      immutableMaxAge: { "Cache-Control": "max-age=2, immutable" },
      immutableExpires: { Date: at(0), Expires: at(2000), "Cache-Control": "immutable" },
      long: { "Cache-Control": "max-age=100" },
      deleted: { "Cache-Control": "max-age=2" },
      named: { "Cache-Control": "max-age=2" },
    };
    const named = await caches.open("expiry");
    const before = {};
    for (const [name, headers] of Object.entries(puts)) {
      const cache = name === "named" ? named : c;
      await cache.put(`${u}/${name}`, new Response(name, { headers }));
      before[name] = await statusOf(cache.match(`${u}/${name}`));
    }
    return before;
  },

  async "expiry-get"(c, u) {
    u = u.replace("expiry-get", "expiry-put");
    const named = await caches.open("expiry");
    const out = { deletedExpired: await c.delete(`${u}/deleted`) };
    for (const name of [
      "maxAge",
      "sMaxAge",
      "age",
      "expires",
      "heuristic",
      "staleWhileRevalidate",
      "immutableMaxAge",
      "immutableExpires",
      "long",
      "deleted",
      "named",
    ])
      out[name] = await statusOf((name === "named" ? named : c).match(`${u}/${name}`));
    out.deleteLong = await c.delete(`${u}/long`);
    return out;
  },

  async "persist-put"(c, u) {
    await caches.default.put(u, new Response("kept in default", { headers: { ...HOUR, ETag: '"p"' } }));
    await (await caches.open("persisted")).put(u, new Response("kept in named", { headers: HOUR }));
    await caches.default.put(`${u}/short`, new Response("short", { headers: { "Cache-Control": "max-age=1" } }));
    return { default: await statusOf(c.match(u)), short: await statusOf(c.match(`${u}/short`)) };
  },

  async "persist-get"(c, u) {
    u = u.replace("persist-get", "persist-put");
    return {
      default: await describe(await caches.default.match(u)),
      named: await describe(await (await caches.open("persisted")).match(u)),
      otherName: await statusOf((await caches.open("other")).match(u)),
      short: await statusOf(caches.default.match(`${u}/short`)),
      conditional: await statusOf(caches.default.match(withHeaders(u, { "If-None-Match": '"p"' }))),
    };
  },
};

// At global scope (while the module is evaluated): opening a cache works, its I/O does not.
const outside = {
  open: settle(async () => typeof (await caches.open("outside"))),
  match: settle(() => caches.default.match("https://example.com/outside")),
  put: settle(() => caches.default.put("https://example.com/outside", new Response("x", { headers: HOUR }))),
  delete: settle(() => caches.default.delete("https://example.com/outside")),
  matchNoArgs: settle(() => caches.default.match()),
  putError: settle(() => caches.default.put("https://example.com/outside", Response.error())),
  putRelative: settle(() => caches.default.put("/outside", new Response("x"))),
  putPost: settle(() => caches.default.put(new Request("https://example.com/x", { method: "POST" }), new Response("x"))),
  matchPost: settle(() => caches.default.match(new Request("https://example.com/x", { method: "POST" }))),
  deleteMailto: settle(() => caches.default.delete("mailto:a@example.com")),
};

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const name = url.pathname.slice(1);
    if (name === "outside") {
      const o = {};
      for (const k of Object.keys(outside)) o[k] = await outside[k];
      o.storedNothing = await statusOf(caches.default.match("https://example.com/outside"));
      return Response.json(o);
    }
    const f = cases[name];
    if (!f) return new Response("no such case", { status: 404 });
    try {
      return Response.json(await f(caches.default, `https://example.com/${name}`));
    } catch (e) {
      return new Response(`${e?.name}: ${e?.message}`, { status: 500 });
    }
  },
};
