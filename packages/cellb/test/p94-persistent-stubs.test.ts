import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";

// statewalker/cellb.dev#393: persistent stubs (workerd's allow_irrevocable_stub_storage).
// `ctx.restore(params)` in a Durable Object with a `[restore](params)` method gives a stub that
// can be passed on and kept in storage; calls on it reach what `[restore](params)` returns, and
// a stub read back from storage (after a restart, too) restores again. Cloudflare OS's gadget
// hooks are built this way.

const WORKER = `
import { DurableObject, RpcTarget, restore } from "cloudflare:workers";

class Greeter extends RpcTarget {
  constructor(gadget, greeting) { super(); this.gadget = gadget; this.greeting = greeting; }
  async greet(name) { return this.greeting + ", " + name + "! (" + (await this.gadget.restores()) + ")"; }
}
export class Gadget extends DurableObject {
  async [restore](params) {
    const n = ((await this.ctx.storage.get("restores")) ?? 0) + 1;
    await this.ctx.storage.put("restores", n);
    if (params.type === "greeter") return new Greeter(this, params.greeting);
    if (params.type === "relay") return new Relay(params.inner);
    throw new TypeError("Unknown restore type: " + params.type);
  }
  async restores() { return (await this.ctx.storage.get("restores")) ?? 0; }
  async hook(greeting) { return this.ctx.restore({ type: "greeter", greeting }); }
  async relay(greeting) {
    return this.ctx.restore({ type: "relay", inner: await this.ctx.restore({ type: "greeter", greeting }) });
  }
  async selfCall() {
    const hook = await this.ctx.restore({ type: "greeter", greeting: "Hi" });
    return [await hook.greet("me"), await hook.greet("me again")];
  }
  async bad() { return (await this.ctx.restore({ type: "nope" })).greet("x"); }
}
class Relay extends RpcTarget {
  constructor(inner) { super(); this.inner = inner; }
  greet(name) { return this.inner.greet("via relay " + name); }
}
export class Plain extends DurableObject {
  async tryRestore() {
    try { await this.ctx.restore({}); return "no error"; } catch (e) { return e.name; }
  }
}
export class Hub extends DurableObject {
  async keep(key, hook) { await this.ctx.storage.put(key, hook); }
  async fire(key, name) { return (await this.ctx.storage.get(key)).greet(name); }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const gadget = ctx.exports.Gadget.getByName("g");
    const hub = ctx.exports.Hub.getByName("h");
    const settle = (p) => Promise.resolve(p).then((v) => v, (e) => e.name + ": " + e.message);
    if (url.pathname === "/setup") {
      const hook = await gadget.hook("Howdy");
      const live = await hook.greet("ada");
      await hub.keep("hook", hook);
      await hub.keep("relay", await gadget.relay("Hello"));
      return Response.json({
        live,
        fired: await hub.fire("hook", "bob"),
        relay: await hub.fire("relay", "cy"),
        selfCall: await gadget.selfCall(),
        bad: await settle(gadget.bad()),
        plain: await ctx.exports.Plain.getByName("p").tryRestore(),
      });
    }
    if (url.pathname === "/fire") return Response.json(await hub.fire("hook", "dee"));
    return new Response("not found", { status: 404 });
  },
};`;

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "p94-"));
  writeFileSync(join(dir, "worker.js"), WORKER);
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "p94",
      main: "worker.js",
      compatibility_date: "2026-01-01",
      compatibility_flags: ["allow_irrevocable_stub_storage"],
      migrations: [{ tag: "v1", new_sqlite_classes: ["Gadget", "Plain", "Hub"] }],
    }),
  );
  return dir;
}

describe("P94 persistent stubs: ctx.restore() and [restore]", () => {
  it("restore, pass on, store, and call again after a restart", async () => {
    const dir = project();
    const data = mkdtempSync(join(tmpdir(), "p94-data-"));
    const load = () =>
      loadNodeProject(dir, { openSql: nodeSqliteOpener(data), files: new MemFilesApi() });
    let { runtime } = await load();
    try {
      expect(await (await runtime.fetch(new Request("http://w/setup"))).json()).toEqual({
        // [restore] runs once per stub, on its first call.
        live: "Howdy, ada! (1)",
        // The stub read back from the hub's storage is a new handle: it restores again.
        fired: "Howdy, bob! (2)",
        // Params may hold persistent stubs; the inner one restores when the relay calls it.
        relay: "Hello, via relay cy! (4)",
        // The object calls its own persistent stub.
        selfCall: ["Hi, me! (5)", "Hi, me again! (5)"],
        bad: "TypeError: Unknown restore type: nope",
        plain: "TypeError",
      });
    } finally {
      await runtime.close();
    }
    ({ runtime } = await load());
    try {
      // The gadget is not running: the stored stub wakes it and restores.
      expect(await (await runtime.fetch(new Request("http://w/fire"))).json()).toBe(
        "Howdy, dee! (7)",
      );
    } finally {
      await runtime.close();
    }
  }, 30_000);
});

// Gate review of statewalker/cellb.dev#411: a stored persistent stub keeps reaching its object
// after the class is renamed, and no stub caller can run [restore] with params of its choosing.
const RENAMED = (cls: string) => `
import { DurableObject, RpcTarget, restore } from "cloudflare:workers";
class Target extends RpcTarget {
  constructor(p) { super(); this.p = p; }
  hi() { return "hi " + this.p.who; }
}
export class ${cls} extends DurableObject {
  [restore](p) { return new Target(p); }
  hook() { return this.ctx.restore({ who: "ada" }); }
}
export class Hub extends DurableObject {
  async keep(h) { await this.ctx.storage.put("k", h); }
  async fire() { return (await this.ctx.storage.get("k")).hi(); }
}
export default {
  async fetch(req, env, ctx) {
    const path = new URL(req.url).pathname;
    const hub = ctx.exports.Hub.getByName("h");
    const settle = (p) => Promise.resolve(p).then((v) => v, (e) => e.name + ": " + e.message);
    if (path === "/setup") await hub.keep(await ctx.exports.${cls}.getByName("g").hook());
    if (path === "/forge")
      return Response.json(await settle(ctx.exports.${cls}.getByName("g")["\\u0000cellb.restore"]({ who: "eve" })));
    return Response.json(await settle(hub.fire()));
  },
};`;

describe("P94 persistent stubs: renamed classes, and [restore] stays private", () => {
  it("a stored stub reaches its object after a class rename; [restore] is not a method", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p94r-"));
    const data = mkdtempSync(join(tmpdir(), "p94r-data-"));
    const write = (cls: string, migrations: unknown[]) => {
      writeFileSync(join(dir, "worker.js"), RENAMED(cls));
      writeFileSync(
        join(dir, "wrangler.jsonc"),
        JSON.stringify({
          name: "p94r",
          main: "worker.js",
          compatibility_date: "2026-01-01",
          compatibility_flags: ["allow_irrevocable_stub_storage"],
          migrations,
        }),
      );
    };
    const load = () =>
      loadNodeProject(dir, { openSql: nodeSqliteOpener(data), files: new MemFilesApi() });
    const v1 = { tag: "v1", new_sqlite_classes: ["Gadget", "Hub"] };
    write("Gadget", [v1]);
    let { runtime } = await load();
    try {
      expect(await (await runtime.fetch(new Request("http://w/setup"))).json()).toBe("hi ada");
      expect(await (await runtime.fetch(new Request("http://w/forge"))).json()).toMatch(
        /^TypeError: The RPC receiver does not implement the method/,
      );
    } finally {
      await runtime.close();
    }
    write("Gizmo", [v1, { tag: "v2", renamed_classes: [{ from: "Gadget", to: "Gizmo" }] }]);
    ({ runtime } = await load());
    try {
      expect(await (await runtime.fetch(new Request("http://w/fire"))).json()).toBe("hi ada");
    } finally {
      await runtime.close();
    }
  }, 30_000);
});
