import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";
import { cellsHttpHandler, remoteRuntime } from "../src/transport/cells-http.js";

// statewalker/cellb.dev#385: cloudflare:workers exports workerd's stub classes, `restore` and
// `tracing`; capnweb (workers build) reads them and passes a Durable Object stub through a
// session, as Cloudflare OS's /api does.
// statewalker/cellb.dev#386: ctx.exports.<Class> is a namespace for every migrated class, with
// or without a binding; a binding to the class shares its objects; env gets no extra name.

const WORKER = `
import { DurableObject, RpcTarget, exports as moduleExports } from "cloudflare:workers";
import { newMessagePortRpcSession } from "capnweb";

export class Notes extends DurableObject {
  async put(v) { await this.ctx.storage.put("v", v); return "put " + v; }
  async get() { return (await this.ctx.storage.get("v")) ?? null; }
}

class Api extends RpcTarget {
  constructor(ctx) { super(); this.ctx = ctx; }
  notes(name) { return this.ctx.exports.Notes.getByName(name); }
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path === "/env") return Response.json(Object.keys(env).filter((k) => !k.startsWith("MINIFLARE")));
    if (path === "/shared") {
      await env.BOUND.getByName("x").put("via binding");
      return Response.json(await moduleExports.Notes.getByName("x").get());
    }
    // A capnweb session over a MessageChannel: the server's main returns a Durable Object
    // stub, the client calls it through the session.
    const { port1, port2 } = new MessageChannel();
    newMessagePortRpcSession(port1, new Api(ctx));
    const api = newMessagePortRpcSession(port2);
    const put = await api.notes("ada").put("one");
    const got = await api.notes("ada").get();
    port1.close();
    port2.close();
    return Response.json({ put, got });
  },
};`;

async function load(bindings: { name: string; class_name: string }[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "p92-"));
  writeFileSync(join(dir, "worker.js"), WORKER);
  // The project resolves capnweb from this package's dependencies.
  symlinkSync(resolve(import.meta.dirname, "../node_modules"), join(dir, "node_modules"));
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "p92",
      main: "worker.js",
      compatibility_date: "2026-01-01",
      durable_objects: { bindings },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Notes"] }],
    }),
  );
  return (await loadNodeProject(dir, { openSql: nodeSqliteOpener(), files: new MemFilesApi() }))
    .runtime;
}

describe("P92 cloudflare:workers names and ctx.exports of migrated classes", () => {
  it("capnweb passes a Durable Object reached through ctx.exports, with no binding", async () => {
    const runtime = await load();
    try {
      const res = await runtime.fetch(new Request("http://w/"));
      expect(await res.json()).toEqual({ put: "put one", got: "one" });
      expect(await (await runtime.fetch(new Request("http://w/env"))).json()).toEqual([]);
    } finally {
      await runtime.close();
    }
  }, 30_000);

  it("a class with no binding is described to and called from another shard", async () => {
    // Shards connect with a "describe" request and call each other's cells by binding name.
    const runtime = await load();
    try {
      await runtime.fetch(new Request("http://w/")); // ada's note: "one"
      const remote = await remoteRuntime(cellsHttpHandler(runtime));
      const ns = remote.env.__CELLS_EXPORTS_Notes as unknown as {
        getByName(n: string): { get(): Promise<unknown> };
      };
      expect(await ns.getByName("ada").get()).toBe("one");
    } finally {
      await runtime.close();
    }
  }, 30_000);

  it("a binding to a migrated class shares its objects with ctx.exports", async () => {
    const runtime = await load([{ name: "BOUND", class_name: "Notes" }]);
    try {
      expect(await (await runtime.fetch(new Request("http://w/shared"))).json()).toBe(
        "via binding",
      );
      expect(await (await runtime.fetch(new Request("http://w/env"))).json()).toEqual(["BOUND"]);
    } finally {
      await runtime.close();
    }
  }, 30_000);
});

// statewalker/cellb.dev#388: version_metadata, and the compatibility flags Cloudflare OS sets.
describe("P92 version_metadata and accepted compatibility flags", () => {
  it("gives a version per load; the flags are not reported unsupported", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p92v-"));
    writeFileSync(
      join(dir, "worker.js"),
      `export default { fetch: (r, env) => Response.json(env.CF_VERSION_METADATA) };`,
    );
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "p92v",
        main: "worker.js",
        compatibility_date: "2026-01-01",
        compatibility_flags: ["allow_irrevocable_stub_storage", "global_fetch_strictly_public"],
        version_metadata: { binding: "CF_VERSION_METADATA" },
      }),
    );
    const versions = [];
    for (let i = 0; i < 2; i++) {
      const { runtime, unsupported } = await loadNodeProject(dir, {
        openSql: nodeSqliteOpener(),
        files: new MemFilesApi(),
      });
      try {
        expect(unsupported.filter((u) => !u.startsWith("compatibility_date:"))).toEqual([]);
        versions.push(await (await runtime.fetch(new Request("http://w/"))).json());
      } finally {
        await runtime.close();
      }
    }
    for (const v of versions) {
      expect(v.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(v.tag).toBe("");
      expect(Number.isNaN(Date.parse(v.timestamp))).toBe(false);
    }
    expect(versions[0].id).not.toBe(versions[1].id);
  }, 30_000);
});
