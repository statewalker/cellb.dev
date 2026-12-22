import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { entrypointStub } from "../src/core/handles.js";
import { guardedFetch, workerNetwork } from "../src/core/network.js";
import { KNOWN_COMPATIBILITY_FLAGS } from "../src/project/host-support.js";
import { redirectsOf, type WranglerConfig } from "../src/project/wrangler.js";
import {
  incomingRequest,
  requestClassOf,
  WorkersRequest,
  workersFetch,
} from "../src/ws/workers-fetch.js";

// statewalker/cellb.dev#274: workerd's Request reads the project's compatibility flags: the
// methods it takes (upper_case_all_http_methods), its `cache` modes (cache_option_enabled,
// cache_no_cache_enabled, cache_reload_enabled), and what a cache mode makes `fetch()` send
// (prepareFetchRequest's headers, serializeCfBlobJson's `cf`, cache_option_preserves_cache_control).
// The conformance scenarios request-flags* hold what workerd serve answers; these cover what they
// cannot show: the global fetch() to a server, and a Fetcher's redirect.

const config = (compatibility_date: string, compatibility_flags?: string[]) =>
  ({ name: "p274", compatibility_date, compatibility_flags }) as WranglerConfig;

/** A server that tells what each request carried, and redirects `/to` to `/echo`. */
let origin = "";
const seen: {
  method?: string;
  url?: string;
  cacheControl?: string;
  pragma?: string;
  body?: string;
  hex?: string;
  length?: string;
  type?: string;
  chunked?: boolean;
}[] = [];
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    seen.push({
      method: req.method,
      url: req.url,
      cacheControl: req.headers["cache-control"],
      pragma: req.headers.pragma,
      body: Buffer.concat(chunks).toString(),
      hex: Buffer.concat(chunks).toString("hex"),
      length: req.headers["content-length"],
      type: req.headers["content-type"],
      chunked: req.headers["transfer-encoding"] === "chunked",
    });
    if (req.url === "/to") {
      res.writeHead(302, { location: "/echo" });
      res.end();
      return;
    }
    res.end("ok");
  });
});
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

/** What the server saw of the requests `run` made. */
async function sent(run: () => Promise<unknown>): Promise<typeof seen> {
  seen.length = 0;
  await run();
  return [...seen];
}

describe("P274 workerd's Request by the project's compatibility flags", () => {
  it("reads the flags of methods and cache modes as workerd's dates give them", () => {
    const flags = (c: WranglerConfig) => {
      const p = redirectsOf(c);
      return [
        p.upperCaseMethods,
        p.cacheOption,
        p.cacheNoCache,
        p.cacheReload,
        p.cacheControlPreserved,
      ];
    };
    // compatibility-date.capnp: upperCaseAllHttpMethods from 2024-10-14, cacheOptionEnabled from
    // 2024-11-11, cacheNoCache implied by it from 2025-08-07, cacheReload experimental,
    // cacheOptionPreservesCacheControl from 2026-11-17.
    expect(flags(config("2024-10-13"))).toEqual([false, false, false, false, false]);
    expect(flags(config("2024-10-14"))).toEqual([true, false, false, false, false]);
    expect(flags(config("2024-11-11"))).toEqual([true, true, false, false, false]);
    expect(flags(config("2025-08-07"))).toEqual([true, true, true, false, false]);
    expect(flags(config("2026-11-17"))).toEqual([true, true, true, false, true]);
    expect(
      flags(
        config("2026-12-17", [
          "no_upper_case_all_http_methods",
          "cache_option_disabled",
          "cache_option_overrides_cache_control",
        ]),
      ),
    ).toEqual([false, false, false, false, false]);
    expect(
      flags(
        config("2024-01-01", [
          "upper_case_all_http_methods",
          "cache_option_enabled",
          "cache_no_cache_enabled",
          "cache_reload_enabled",
          "cache_option_preserves_cache_control",
        ]),
      ),
    ).toEqual([true, true, true, true, true]);
    // A project may name them without being told they are unsupported.
    for (const f of [
      "upper_case_all_http_methods",
      "no_upper_case_all_http_methods",
      "cache_option_enabled",
      "cache_option_disabled",
      "cache_no_cache_enabled",
      "cache_no_cache_disabled",
      "cache_reload_enabled",
      "cache_reload_disabled",
      "cache_option_preserves_cache_control",
      "cache_option_overrides_cache_control",
    ])
      expect(KNOWN_COMPATIBILITY_FLAGS).toContain(f);
  });

  it("gives each set of flags a Request class of its own, made once", () => {
    expect(requestClassOf({})).toBe(WorkersRequest);
    const Early = requestClassOf({ upperCaseMethods: false, cacheOption: false });
    expect(
      requestClassOf({ upperCaseMethods: false, cacheOption: false, redirectError: false }),
    ).toBe(Early);
    const req = new Early("http://x/", { method: "PATCH", cf: { a: 1 } } as RequestInit);
    expect([req instanceof WorkersRequest, req instanceof Request, req.method]).toEqual([
      true,
      true,
      "PATCH",
    ]);
    expect(() => new Early("http://x/", { method: "patch" })).toThrow(
      new TypeError("Invalid HTTP method string: patch"),
    );
    // Without cache_option_enabled a Request has no `cache` (workerd declares none), and its
    // copies are of the project's class too.
    expect(["cache" in Early.prototype, "cache" in req, req.cache]).toEqual([
      false,
      false,
      undefined,
    ]);
    const copy = req.clone();
    expect([
      Object.getPrototypeOf(copy) === Early.prototype,
      (copy as { cf?: unknown }).cf,
    ]).toEqual([true, { a: 1 }]);
    expect(() => new Early("http://x/", { cache: "no-store" })).toThrow(
      new Error("The 'cache' field on 'RequestInitializerDict' is not implemented."),
    );
  });

  it("sends a method as workerd does, refusing one kj does not know", async () => {
    const fetch = workersFetch(globalThis.fetch);
    expect(await sent(() => fetch(`${origin}/a`, { method: "patch" }))).toMatchObject([
      { method: "PATCH" },
    ]);
    expect(
      await sent(() => fetch(new WorkersRequest(`${origin}/a`, { method: "purge" }))),
    ).toMatchObject([{ method: "PURGE" }]);
    const early = workersFetch(globalThis.fetch, { upperCaseMethods: false });
    expect(
      await sent(() =>
        expect(early(`${origin}/a`, { method: "patch" })).rejects.toThrow(
          new TypeError("Invalid HTTP method string: patch"),
        ),
      ),
    ).toEqual([]);
    expect(
      await sent(() =>
        expect(fetch(`${origin}/a`, { method: "M-SEARCH" })).rejects.toThrow(
          new TypeError("Invalid HTTP method string: M-SEARCH"),
        ),
      ),
    ).toEqual([]);
  });

  it("sends the headers a cache mode adds, never the host's own", async () => {
    const fetch = workersFetch(globalThis.fetch);
    // prepareFetchRequest: Cache-Control and Pragma "no-cache" unless the request has them (the
    // host's fetch would send `max-age=0` for "no-cache", and nothing else).
    for (const cache of ["no-store", "no-cache"] as RequestCache[])
      expect(await sent(() => fetch(`${origin}/a`, { cache }))).toMatchObject([
        { cacheControl: "no-cache", pragma: "no-cache" },
      ]);
    expect(
      await sent(() =>
        fetch(`${origin}/a`, { cache: "no-cache", headers: { "cache-control": "max-age=5" } }),
      ),
    ).toMatchObject([{ cacheControl: "max-age=5", pragma: "no-cache" }]);
    // A Request's own mode, as the request fetch() makes of it.
    expect(
      await sent(() => fetch(new WorkersRequest(`${origin}/a`, { cache: "no-store" }))),
    ).toMatchObject([{ cacheControl: "no-cache", pragma: "no-cache" }]);
    expect(await sent(() => fetch(`${origin}/a`))).toMatchObject([
      { cacheControl: undefined, pragma: undefined },
    ]);
    // "reload" only with cache_reload_enabled; wrapped twice (a bundle's fetch over the
    // internet service's), it is checked once, by the project's flags.
    const reload = workersFetch(workersFetch(globalThis.fetch), { cacheReload: true });
    expect(await sent(() => reload(`${origin}/a`, { cache: "reload" }))).toMatchObject([
      { cacheControl: "no-cache", pragma: "no-cache" },
    ]);
    expect(
      await sent(() =>
        expect(fetch(`${origin}/a`, { cache: "reload" })).rejects.toThrow(
          new TypeError("Unsupported cache mode: reload"),
        ),
      ),
    ).toEqual([]);
    // The cf a cache mode cannot go with is refused before anything is sent.
    expect(
      await sent(() =>
        expect(
          fetch(`${origin}/a`, { cache: "no-store", cf: { cacheTtl: 5 } } as RequestInit),
        ).rejects.toThrow(
          new TypeError("CacheTtl: 5, is not compatible with cache: no-store header."),
        ),
      ),
    ).toEqual([]);
  });

  it('refuses a redirect under redirect: "error" with workerd\'s error, following none', async () => {
    const fetch = workersFetch(globalThis.fetch, { redirectError: true });
    const refused = new TypeError(
      'Received a redirect response with redirect mode set to "error".',
    );
    expect(
      await sent(() =>
        expect(fetch(`${origin}/to`, { redirect: "error" })).rejects.toThrow(refused),
      ),
    ).toMatchObject([{ url: "/to" }]);
    const ErrorRequest = requestClassOf({ redirectError: true });
    expect(
      await sent(() =>
        expect(fetch(new ErrorRequest(`${origin}/to`, { redirect: "error" }))).rejects.toThrow(
          refused,
        ),
      ),
    ).toMatchObject([{ url: "/to" }]);
    // Anything else answers as it is.
    const res = await fetch(`${origin}/a`, { redirect: "error" });
    expect([res.status, await res.text()]).toEqual([200, "ok"]);
  });

  it("keeps a cache mode's headers and the cf it makes across a Fetcher's redirect", async () => {
    const far: { path: string; cacheControl: string | null; cf: unknown; frozen: boolean }[] = [];
    const target = {
      fetch(req: Request) {
        const { pathname } = new URL(req.url);
        const cf = (req as { cf?: unknown }).cf;
        far.push({
          path: pathname,
          cacheControl: req.headers.get("cache-control"),
          cf,
          frozen: Object.isFrozen(cf),
        });
        return pathname === "/to"
          ? new Response(null, { status: 302, headers: { location: "/echo" } })
          : new Response("ok");
      },
    };
    const policies = [{}, { cacheControlPreserved: false }];
    for (const policy of policies) {
      far.length = 0;
      const stub = entrypointStub(target, {}, {}, undefined, policy);
      const res: Response = await stub.fetch("http://x/to", {
        cache: "no-store",
        cf: { a: 1 },
      } as RequestInit);
      expect([res.status, res.redirected]).toEqual([200, true]);
      const cf = {
        a: 1,
        cacheTtl: -1,
        cacheLevel: "bypass",
        ...(policy === policies[1] ? { cacheControl: "no-store" } : {}),
      };
      expect(far).toEqual([
        { path: "/to", cacheControl: "no-cache", cf, frozen: true },
        { path: "/echo", cacheControl: "no-cache", cf, frozen: true },
      ]);
    }
  });

  it("leaves a cache mode's headers to the host's network, as its no-store", async () => {
    // The host's fetch adds workerd's headers for its own "no-store" (Cache-Control and Pragma
    // "no-cache", each unless the request has one: Node's and Chromium's alike), and a browser
    // sends those cross-origin without a CORS preflight, which headers Worker code's request
    // carried would need. So the internet service (guardedFetch) gets the host's mode, and the
    // request no headers of the mode's.
    const given: { cache?: RequestCache; cacheControl: string | null; pragma: string | null }[] =
      [];
    const host = ((input: RequestInfo | URL, init?: RequestInit) => {
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      given.push({
        cache: init?.cache,
        cacheControl: headers.get("cache-control"),
        pragma: headers.get("pragma"),
      });
      return globalThis.fetch(input, init);
    }) as typeof fetch;
    const internet = guardedFetch(host, workerNetwork({ allow: ["public", "private", "local"] }));
    const fetch = workersFetch(internet);
    for (const cache of ["no-store", "no-cache"] as RequestCache[]) {
      given.length = 0;
      expect(await sent(() => fetch(`${origin}/a`, { cache }))).toMatchObject([
        { cacheControl: "no-cache", pragma: "no-cache" },
      ]);
      expect(given).toEqual([{ cache: "no-store", cacheControl: null, pragma: null }]);
    }
    given.length = 0;
    expect(
      await sent(() =>
        fetch(`${origin}/a`, { cache: "no-cache", headers: { "cache-control": "max-age=5" } }),
      ),
    ).toMatchObject([{ cacheControl: "max-age=5", pragma: "no-cache" }]);
    expect(given).toEqual([{ cache: "no-store", cacheControl: "max-age=5", pragma: null }]);
    // Wrapped twice (a bundle's fetch over the project's), the outer one hands the request on
    // with its own mode, checked once, by the outer's flags: "reload" goes, and a cacheTtl
    // "no-cache" takes is not refused as "no-store"'s.
    const twice = workersFetch(fetch, { cacheReload: true });
    for (const init of [
      { cache: "reload" },
      { cache: "no-cache", cf: { cacheTtl: 5 } },
    ] as RequestInit[]) {
      given.length = 0;
      expect(await sent(() => twice(`${origin}/a`, init))).toMatchObject([
        { cacheControl: "no-cache", pragma: "no-cache" },
      ]);
      expect(given).toEqual([{ cache: "no-store", cacheControl: null, pragma: null }]);
    }
    // No mode, no host mode.
    given.length = 0;
    await (await fetch(`${origin}/a`)).text();
    expect(given).toEqual([{ cache: undefined, cacheControl: null, pragma: null }]);
  });

  it("copies the cf it is given as JSON, refusing one that is no JSON as workerd's copy does", () => {
    // workerd's Request constructor deep-clones `cf` through JSON (jsg::deepClone, util.c++): a
    // value JSON cannot hold throws from the constructor; a later change to the given object, or a
    // field JSON drops, is not the request's.
    const cf = { cacheKey: "k", gone: undefined, n: { m: 1 } };
    const req = new WorkersRequest("https://example.com/", { cf } as RequestInit);
    cf.n.m = 2;
    expect((req as unknown as { cf: unknown }).cf).toEqual({ cacheKey: "k", n: { m: 1 } });
    expect(Object.keys((req as unknown as { cf: object }).cf)).toEqual(["cacheKey", "n"]);
    expect(
      () => new WorkersRequest("https://example.com/", { cf: { n: 1n } } as RequestInit),
    ).toThrow(new TypeError("Do not know how to serialize a BigInt"));
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => new WorkersRequest("https://example.com/", { cf: cycle } as RequestInit)).toThrow(
      TypeError,
    );
  });

  it("reads the flags of bodies as workerd's dates give them", () => {
    const flags = (c: WranglerConfig) => {
      const p = redirectsOf(c);
      return [p.iterableBodies, p.iterableOverride];
    };
    // compatibility-date.capnp: fetchIterableTypeSupport from 2026-02-19, its override
    // adjustment implied by it from 2026-01-15.
    expect(flags(config("2026-02-18"))).toEqual([false, false]);
    expect(flags(config("2026-02-19"))).toEqual([true, true]);
    expect(flags(config("2024-01-01", ["fetch_iterable_type_support"]))).toEqual([true, false]);
    expect(flags(config("2026-12-17", ["no_fetch_iterable_type_support"]))).toEqual([false, false]);
    expect(
      flags(config("2026-12-17", ["no_fetch_iterable_type_support_override_adjustment"])),
    ).toEqual([true, false]);
    for (const f of [
      "fetch_iterable_type_support",
      "no_fetch_iterable_type_support",
      "fetch_iterable_type_support_override_adjustment",
      "no_fetch_iterable_type_support_override_adjustment",
    ])
      expect(KNOWN_COMPATIBILITY_FLAGS).toContain(f);
  });

  it("sends an iterable body as its values, a stream without duplex, as workerd does", async () => {
    const fetch = workersFetch(globalThis.fetch, redirectsOf(config("2026-12-17")));
    const enc = (t: string) => new TextEncoder().encode(t);
    async function* parts() {
      yield enc("a");
      yield enc("b");
    }
    const post = (body: unknown) => ({ method: "POST", body }) as RequestInit;
    // fetch_iterable_type_support: streamed, without a Content-Type.
    expect(await sent(() => fetch(`${origin}/body`, post(parts())))).toMatchObject([
      { method: "POST", body: "ab", type: undefined, chunked: true },
    ]);
    expect(await sent(() => fetch(`${origin}/body`, post([enc("c"), enc("d")])))).toMatchObject([
      { body: "cd", type: undefined },
    ]);
    // workerd takes a stream without `duplex`, which Node's fetch() refuses.
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(enc("e"));
        c.close();
      },
    });
    expect(await sent(() => fetch(`${origin}/body`, post(stream)))).toMatchObject([{ body: "e" }]);
    // A Request given as the init (here an incoming one, whose redirect mode the host's is not)
    // gives its body too.
    const incoming = incomingRequest(new WorkersRequest(`${origin}/x`, post("f")));
    expect(
      await sent(() => fetch(`${origin}/body`, incoming as unknown as RequestInit)),
    ).toMatchObject([{ method: "POST", body: "f" }]);
    // Without the flag an iterable is its text.
    const old = workersFetch(globalThis.fetch, redirectsOf(config("2025-01-01")));
    expect(await sent(() => old(`${origin}/body`, post([enc("c"), enc("d")])))).toMatchObject([
      { body: "99,100", type: "text/plain;charset=UTF-8" },
    ]);
  });

  it("sends a text with a lone surrogate as workerd's bytes, with a text's content type", async () => {
    // statewalker/cellb.dev#568: workerd's Body holds a text as jsg converts it, a lone surrogate
    // as its own three bytes (WTF-8), where the host writes U+FFFD. The request-text-bytes
    // scenario holds what a Request, a Response and a Fetcher hold; this, the global fetch().
    const fetch = workersFetch(globalThis.fetch);
    const post = (body: unknown, headers?: HeadersInit) =>
      ({ method: "POST", body, headers }) as RequestInit;
    expect(await sent(() => fetch(`${origin}/body`, post("a\ud800b")))).toMatchObject([
      { hex: "61eda08062", length: "5", type: "text/plain;charset=UTF-8" },
    ]);
    // A content type given stays.
    expect(
      await sent(() => fetch(`${origin}/body`, post("a\udc00", { "content-type": "x/y" }))),
    ).toMatchObject([{ hex: "61edb080", length: "4", type: "x/y" }]);
    // A Request's body and headers, its own or copied with a new body.
    expect(
      await sent(() => fetch(new WorkersRequest(`${origin}/body`, post("r\ud800")))),
    ).toMatchObject([{ hex: "72eda080", type: "text/plain;charset=UTF-8" }]);
    const put = new WorkersRequest(`${origin}/body`, {
      method: "PUT",
      headers: { "content-type": "a/b" },
    });
    expect(await sent(() => fetch(put, { body: "c\ud800" }))).toMatchObject([
      { method: "PUT", hex: "63eda080", type: "a/b" },
    ]);
    // A well-formed text is the host's own, as before.
    expect(await sent(() => fetch(`${origin}/body`, post("a\ud83d\ude00")))).toMatchObject([
      { hex: "61f09f9880", type: "text/plain;charset=UTF-8" },
    ]);
  });
});
