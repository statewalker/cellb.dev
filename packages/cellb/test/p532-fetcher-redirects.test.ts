import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { asyncStub, entrypointStub } from "../src/core/handles.js";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";
import { KNOWN_COMPATIBILITY_FLAGS } from "../src/project/host-support.js";
import {
  incomingRequest,
  redirectPolicyOf,
  WorkersRequest,
  workersFetch,
} from "../src/ws/workers-fetch.js";

// statewalker/cellb.dev#532: a Fetcher's fetch() follows the redirects the far side answers, as
// workerd's fetchImplNoOutputLock does (api/http.c++), once, in the caller's Fetcher: the far side
// reads every request as an incoming one (redirect "manual"). The conformance scenarios
// fetcher-redirects and fetcher-redirects-services hold what workerd answers; these cover what
// they cannot show.

/** The far side: `/to` redirects to `/echo` (or answers `status`), `/echo` tells what it read. */
function farSide(seen: string[], answer?: (req: Request) => Response | Promise<Response>) {
  return {
    async fetch(req: Request) {
      seen.push(`${req.method} ${req.url} ${req.redirect}`);
      const custom = await answer?.(req);
      if (custom) return custom;
      const url = new URL(req.url);
      if (url.pathname === "/to")
        return new Response(null, { status: 302, headers: { location: "/echo" } });
      return new Response(`${req.method} ${req.url}`);
    },
  };
}

describe("P532 a Fetcher follows redirects, as workerd's", () => {
  it("follows once, in the caller's Fetcher, when stubs are nested", async () => {
    const seen: string[] = [];
    const inner = entrypointStub(farSide(seen), {}, {});
    const outer = asyncStub(
      () => undefined,
      (req) => inner.fetch(req),
    );
    const res: Response = await outer.fetch("http://x/to");
    expect([res.status, res.url, res.redirected, await res.text()]).toEqual([
      200,
      "http://x/echo",
      true,
      "GET http://x/echo",
    ]);
    expect(seen).toEqual(["GET http://x/to manual", "GET http://x/echo manual"]);
  });

  it("hands back a redirect whose Location is empty", async () => {
    const seen: string[] = [];
    const stub = entrypointStub(
      farSide(seen, () => new Response("moved", { status: 301, headers: { location: "" } })),
      {},
      {},
    );
    const res: Response = await stub.fetch("http://x/to");
    expect([res.status, res.redirected, await res.text()]).toEqual([301, false, "moved"]);
    expect(seen).toHaveLength(1);
  });

  it("hands back the redirect a request that arrived gets", async () => {
    const seen: string[] = [];
    const stub = entrypointStub(farSide(seen), {}, {});
    const res: Response = await stub.fetch(incomingRequest(new Request("http://x/to")));
    expect([res.status, res.headers.get("location"), res.redirected]).toEqual([
      302,
      "/echo",
      false,
    ]);
  });

  it("reads the redirect's body to its end before it follows", async () => {
    const seen: string[] = [];
    let pulled = 0;
    let drained = false;
    const stub = entrypointStub(
      farSide(seen, (req) => {
        if (new URL(req.url).pathname !== "/to") {
          seen.push(`drained before: ${drained}`);
          return undefined as never;
        }
        const body = new ReadableStream<Uint8Array>({
          pull(c) {
            if (++pulled > 3) {
              drained = true;
              c.close();
            } else c.enqueue(new Uint8Array(1024));
          },
        });
        return new Response(body, { status: 307, headers: { location: "/echo" } });
      }),
      {},
      {},
    );
    expect((await stub.fetch("http://x/to")).status).toBe(200);
    expect(seen).toContain("drained before: true");
  });

  // workerd's wait for the answer is cancelled by the signal (maybeCancelWrap): the caller gets the
  // reason as it crosses back (a copy), and no second hop is sent (P04).
  it("rejects for a caller that aborted while it waited, and follows no further", async () => {
    const controller = new AbortController();
    const seen: string[] = [];
    const stub = entrypointStub(
      farSide(seen, (req) => {
        if (new URL(req.url).pathname !== "/to") return undefined as never;
        controller.abort(new Error("stop here"));
        return new Response(null, { status: 302, headers: { location: "/echo" } });
      }),
      {},
      {},
    );
    const e = await stub.fetch("http://x/to", { signal: controller.signal }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBe(controller.signal.reason);
    expect((e as Error).message).toBe("stop here");
    expect(seen).toHaveLength(1);
  });

  it("refuses a redirect mode workerd refuses, as a rejection", async () => {
    const stub = entrypointStub(farSide([]), {}, {});
    const sent = stub.fetch("http://x/to", { redirect: "error" });
    expect(sent).toBeInstanceOf(Promise);
    await expect(sent).rejects.toThrow(
      'Invalid redirect value. Use "follow" or "manual". To use "error", enable the fetch_redirect_error compatibility flag.',
    );
  });

  it("follows through a loaded Worker's entrypoint and inside its isolate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p532-loader-"));
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "p532",
        main: "index.js",
        compatibility_date: "2026-01-01",
        worker_loaders: [{ binding: "LOADER" }],
      }),
    );
    const child = `export default {
      async fetch(req, env, ctx) {
        const url = new URL(req.url);
        if (url.pathname === "/to") return new Response(null, { status: 307, headers: { location: "/echo" } });
        if (url.pathname === "/self") {
          const r = await ctx.exports.default.fetch("http://child/to", { method: "POST", body: "again" });
          return Response.json({ url: r.url, redirected: r.redirected, text: await r.text() });
        }
        return new Response(req.method + " " + req.url + " " + req.redirect + " " + (await req.text()));
      },
    };`;
    writeFileSync(
      join(dir, "index.js"),
      `export default { async fetch(req, env) {
        const w = env.LOADER.get("c1", () => ({ compatibilityDate: "2026-01-01", mainModule: "c.js", modules: { "c.js": ${JSON.stringify(child)} } }));
        const e = w.getEntrypoint();
        const r = await e.fetch("http://child/to", { method: "POST", body: "data" });
        const manual = await e.fetch("http://child/to", { redirect: "manual" });
        const self = await (await e.fetch("http://child/self")).json();
        return Response.json({
          followed: [r.status, r.url, r.redirected, await r.text()],
          manual: [manual.status, manual.headers.get("location"), manual.redirected],
          self,
        });
      } };`,
    );
    const { runtime } = await loadNodeProject(dir, {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
    });
    try {
      const res = await runtime.fetch(new Request("http://p532/"));
      expect(await res.json()).toEqual({
        followed: [200, "http://child/echo", true, "POST http://child/echo manual data"],
        manual: [307, "/echo", false],
        self: {
          url: "http://child/echo",
          redirected: true,
          text: "POST http://child/echo manual again",
        },
      });
    } finally {
      await runtime.close();
    }
  }, 30_000);

  it("gives a loaded Worker workerd's AbortController and AbortSignal", async () => {
    // A loaded Worker's free names come from its isolate's globals module (node-project.ts):
    // workerd's abort reasons there too, and a Fetcher's call it aborts rejects with them.
    const dir = mkdtempSync(join(tmpdir(), "p532-abort-"));
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "p532",
        main: "index.js",
        compatibility_date: "2026-01-01",
        worker_loaders: [{ binding: "LOADER" }],
      }),
    );
    const child = `export default {
      async fetch(req, env, ctx) {
        if (new URL(req.url).pathname === "/slow") return new Promise(() => {});
        const c = new AbortController();
        c.abort();
        const reason = c.signal.reason;
        const timeout = AbortSignal.timeout(1);
        await new Promise((r) => setTimeout(r, 30));
        const w = new AbortController();
        setTimeout(() => w.abort(), 30);
        const waited = await ctx.exports.default
          .fetch("http://child/slow", { signal: w.signal })
          .then(() => "answered", (e) => e.name + ": " + e.message);
        return Response.json({
          reason: [reason.name, reason.message],
          timeout: [timeout.reason.name, timeout.reason.message],
          waited,
        });
      },
    };`;
    writeFileSync(
      join(dir, "index.js"),
      `export default { async fetch(req, env) {
        const w = env.LOADER.get("a1", () => ({ compatibilityDate: "2026-01-01", mainModule: "c.js", modules: { "c.js": ${JSON.stringify(child)} } }));
        return w.getEntrypoint().fetch("http://child/");
      } };`,
    );
    const { runtime } = await loadNodeProject(dir, {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
    });
    try {
      const res = await runtime.fetch(new Request("http://p532/"));
      expect(await res.json()).toEqual({
        reason: ["AbortError", "The operation was aborted"],
        timeout: ["TimeoutError", "The operation was aborted due to timeout"],
        waited: "AbortError: The operation was aborted",
      });
    } finally {
      await runtime.close();
    }
  }, 30_000);

  it("reads the compatibility flags a redirect depends on, as workerd's dates give them", () => {
    // compatibility-date.capnp: stripAuthorizationOnCrossOriginRedirect from 2025-09-01,
    // fetchRedirectError from 2026-12-22, each with its disable flag.
    expect(redirectPolicyOf("2025-08-31")).toEqual({
      redirectError: false,
      stripAuthorization: false,
    });
    expect(redirectPolicyOf("2025-09-01")).toEqual({
      redirectError: false,
      stripAuthorization: true,
    });
    expect(redirectPolicyOf("2026-12-22")).toEqual({
      redirectError: true,
      stripAuthorization: true,
    });
    expect(
      redirectPolicyOf("2027-01-01", [
        "no_fetch_redirect_error",
        "retain_authorization_on_cross_origin_redirect",
      ]),
    ).toEqual({ redirectError: false, stripAuthorization: false });
    expect(
      redirectPolicyOf("2024-01-01", [
        "fetch_redirect_error",
        "strip_authorization_on_cross_origin_redirect",
      ]),
    ).toEqual({ redirectError: true, stripAuthorization: true });
    // A project may name them without being told they are unsupported.
    for (const f of [
      "fetch_redirect_error",
      "no_fetch_redirect_error",
      "strip_authorization_on_cross_origin_redirect",
      "retain_authorization_on_cross_origin_redirect",
    ])
      expect(KNOWN_COMPATIBILITY_FLAGS).toContain(f);
  });

  it("keeps Authorization across origins for a project dated before 2025-09-01", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p532-auth-"));
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "p532-auth",
        main: "index.js",
        compatibility_date: "2025-06-01",
        services: [{ binding: "SELF", service: "p532-auth" }],
        durable_objects: { bindings: [{ name: "OBJ", class_name: "Obj" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["Obj"] }],
      }),
    );
    writeFileSync(
      join(dir, "index.js"),
      `import { DurableObject } from "cloudflare:workers";
      const far = (req) => new URL(req.url).pathname === "/to"
        ? new Response(null, { status: 302, headers: { location: "http://other.example/echo" } })
        : new Response(req.headers.get("authorization") ?? "none");
      export class Obj extends DurableObject { fetch(req) { return far(req); } }
      export default {
        async fetch(req, env) {
          if (new URL(req.url).pathname !== "/") return far(req);
          const init = { headers: { authorization: "Bearer t" } };
          const read = async (p) => { const r = await p; return [r.url, await r.text()]; };
          return Response.json({
            self: await read(env.SELF.fetch("http://x/to", init)),
            object: await read(env.OBJ.getByName("a").fetch("http://x/to", init)),
          });
        },
      };`,
    );
    const { runtime, unsupported } = await loadNodeProject(dir, {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
    });
    try {
      expect(unsupported).toEqual([]);
      const res = await runtime.fetch(new Request("http://p532/"));
      expect(await res.json()).toEqual({
        self: ["http://other.example/echo", "Bearer t"],
        object: ["http://other.example/echo", "Bearer t"],
      });
    } finally {
      await runtime.close();
    }
  }, 30_000);
});

// A Worker's global fetch() on Node (undici): what workerd's fetch() over the internet service does
// with a request the Worker received, a URL's credentials, and a body's framing.
describe("P532 a Worker's global fetch(), as workerd's", () => {
  async function origin(
    answer: (req: IncomingMessage, body: string) => [number, Record<string, string>, string],
  ) {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const [status, headers, text] = answer(req, body);
        res.writeHead(status, headers).end(text);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, close: () => server.close() };
  }

  it("hands back the redirect a request that arrived gets (statewalker/cellb.dev#532)", async () => {
    const o = await origin((req) =>
      req.url === "/to" ? [302, { location: "/echo" }, "moved"] : [200, {}, "echo"],
    );
    try {
      const fetchOf = workersFetch(globalThis.fetch);
      const arrived = incomingRequest(new WorkersRequest(`${o.url}/to`));
      const res = await fetchOf(arrived);
      expect([res.status, res.redirected, await res.text()]).toEqual([302, false, "moved"]);
      // A copy keeps "manual"; one asked otherwise follows.
      expect((await fetchOf(new WorkersRequest(`${o.url}/to`, arrived))).status).toBe(302);
      const followed = await fetchOf(arrived, { redirect: "follow" });
      expect([followed.status, followed.redirected]).toEqual([200, true]);
      expect((await fetchOf(`${o.url}/to`)).status).toBe(200);
    } finally {
      o.close();
    }
  });

  it("sends a URL's credentials nowhere, and keeps them in the answer's url", async () => {
    const o = await origin((req) => [200, {}, `${req.url} ${req.headers.authorization ?? "none"}`]);
    try {
      const fetchOf = workersFetch(globalThis.fetch);
      const url = `${o.url.replace("//", "//u:p@")}/creds`;
      for (const input of [url, new URL(url), new WorkersRequest(url), `${url}#f`]) {
        const res = await fetchOf(input);
        expect([res.url, await res.text()]).toEqual([url, "/creds none"]);
      }
    } finally {
      o.close();
    }
  });

  it("forwards a request that crossed a Fetcher with a stream body", async () => {
    const o = await origin((req, body) => [200, {}, `${req.headers["transfer-encoding"]} ${body}`]);
    try {
      const fetchOf = workersFetch(globalThis.fetch);
      const stub = entrypointStub(
        { fetch: (req: Request) => fetchOf(new WorkersRequest(`${o.url}/up`, req)) },
        {},
        {},
      );
      const body = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode("abc"));
          c.close();
        },
      });
      const res: Response = await stub.fetch("http://x/", {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit);
      expect(await res.text()).toBe("chunked abc");
    } finally {
      o.close();
    }
  });
});
