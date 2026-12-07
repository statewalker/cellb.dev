import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";

// statewalker/cellb.dev#387: a function or an RpcTarget passed over RPC in one runtime reaches the
// callee as a stub of it, as on workerd: callable, with dup() and [Symbol.dispose], calls
// returning promises. Code that keeps a callback past the call (Cloudflare OS's Overseer does
// `notifyClosed.dup()`, its subscribers `subscriber.dup()`) needs it. A stub of an object has
// workerd's RpcStub.prototype, by which capnweb passes it on.

const WORKER = `
import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
const describe = (v) => ({
  type: typeof v,
  dup: typeof v?.dup,
  dispose: typeof v?.[Symbol.dispose],
});
export class Keeper extends DurableObject {
  keep(callback, watcher) {
    this.callback = callback.dup();
    this.watcher = watcher.dup();
    callback[Symbol.dispose]();
    watcher[Symbol.dispose]();
    return { callback: describe(callback), watcher: describe(watcher) };
  }
  async fire(s) {
    return [await this.callback(s), await this.watcher.seen(s)];
  }
  give() {
    return { notify: (s) => "notified " + s };
  }
  target() {
    return new Watcher();
  }
  get() {
    return { foo: { bar: 42 } };
  }
  async use(v) {
    return JSON.stringify(await v);
  }
  store() {
    try {
      this.ctx.storage.kv.put("k", this.env.KEEPER.getByName("b"));
      return "stored";
    } catch (e) {
      return e.name + ": " + e.message;
    }
  }
}
export class Service extends WorkerEntrypoint {
  take(callback) { return describe(callback); }
}
class Watcher extends RpcTarget {
  constructor() { super(); this.log = []; }
  seen(s) { this.log.push(s); return this.log.length; }
}
export default {
  async fetch(request, env) {
    const keeper = env.KEEPER.getByName("a");
    const watcher = new Watcher();
    const kept = await keeper.keep((s) => "called " + s, watcher);
    const fired = await keeper.fire("later");
    const given = await keeper.give();
    return Response.json({
      kept,
      fired,
      log: watcher.log,
      given: { ...describe(given.notify), result: await given.notify("x") },
      service: await env.SERVICE.take(() => 1),
      // A pipelined RpcPromise passed on is its value, not a stub of it.
      pipelined: await keeper.use(keeper.get().foo),
      // A Durable Object stub is refused by storage with workerd's reason.
      stored: await keeper.store(),
      // capnweb (Cloudflare OS's RPC to the browser) knows workerd's stubs by their prototype.
      // RpcStub is the global, as in workerd (cloudflare:workers lacks it: statewalker/cellb.dev#385).
      prototypes: [
        Object.getPrototypeOf(await keeper.target()) === RpcStub.prototype,
        Object.getPrototypeOf(keeper) === RpcStub.prototype,
      ],
    });
  },
};`;

describe("P89 functions and RpcTargets cross RPC as stubs, as on workerd", () => {
  it("arrive with dup() and [Symbol.dispose], and a dup outlives the original", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p89-"));
    writeFileSync(join(dir, "worker.js"), WORKER);
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "p89",
        main: "worker.js",
        compatibility_date: "2026-01-01",
        durable_objects: { bindings: [{ name: "KEEPER", class_name: "Keeper" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["Keeper"] }],
        services: [{ binding: "SERVICE", service: "p89", entrypoint: "Service" }],
      }),
    );
    const { runtime } = await loadNodeProject(dir, {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
    });
    try {
      const stub = { type: "function", dup: "function", dispose: "function" };
      const text = await (await runtime.fetch(new Request("http://w/"))).text();
      expect(text.startsWith("{") ? JSON.parse(text) : text).toEqual({
        kept: { callback: stub, watcher: { ...stub, type: "object" } },
        fired: ["called later", 1],
        log: ["later"],
        given: { ...stub, result: "notified x" },
        service: stub,
        pipelined: '{"bar":42}',
        stored:
          "DataCloneError: Only ctx.exports.<name>({ props }) stubs and class handles can be stored.",
        prototypes: [true, true],
      });
    } finally {
      await runtime.close();
    }
  });
});
