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
import { DurableObject, RpcTarget, ServiceStub, WorkerEntrypoint } from "cloudflare:workers";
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
  callUpdated(target) {
    return target.updated(21);
  }
  keepForeign(stub) {
    this.foreign = stub.dup();
  }
  pingForeign() {
    return this.foreign.ping();
  }
  dropForeign() {
    this.foreign[Symbol.dispose]();
  }
  useForeign(stub) {
    return stub.ping();
  }
  hi(target) {
    return target.hi();
  }
  prototypeOf(v) {
    return Object.getPrototypeOf(v) === RpcStub.prototype;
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
// A callable RpcTarget, as capnweb's stubs are: a Proxy over a function whose prototype chain
// leads to RpcTarget. workerd passes it as an RpcTarget.
class CallableTarget extends RpcTarget {}
const callableTarget = () =>
  new Proxy(() => "called", { getPrototypeOf: () => CallableTarget.prototype });
// A target whose method has no Function.prototype.apply, as a capnweb stub's method (a Proxy
// that reads \`apply\` as a remote property): the call goes through the function itself.
class RemoteLike extends RpcTarget {
  constructor() {
    super();
    this.updated = (n) => n * 2;
    Object.setPrototypeOf(this.updated, null);
  }
}
const remoteLike = () => new RemoteLike();
// A stub of another RPC system (capnweb's): dup() gives an independent handle, and a handle
// disposed is dead. Passed over RPC, the callee's stub holds a dup of its own, as on workerd
// (rpc_params_dup_stubs), so the caller can dispose its copy when the call returns.
class ForeignStub extends RpcTarget {
  dup() { return foreignStub(this.state); }
  ping() { if (this.disposed) throw new Error("disposed"); return "pong"; }
  [Symbol.dispose]() { if (!this.disposed) { this.disposed = true; this.state.alive--; } }
}
// Callable, as capnweb's stubs are: a function whose prototype is the stub class.
const foreignStub = (state = { alive: 0 }) => {
  const stub = () => "called";
  Object.setPrototypeOf(stub, ForeignStub.prototype);
  Object.assign(stub, { state, disposed: false });
  state.alive++;
  return stub;
};
// A user's own RpcTarget with dup() and [Symbol.dispose]: not another RPC system's stub.
class Resource extends RpcTarget {
  constructor() { super(); this.dups = 0; }
  dup() { this.dups++; return 7; }
  [Symbol.dispose]() {}
  hi() { return "hi"; }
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
      // A method is called as itself, not through its \`apply\` property.
      updated: await keeper.callUpdated(remoteLike()),
      // A foreign stub the caller disposes after the call stays alive in the callee's dup.
      foreign: await (async () => {
        const stub = foreignStub();
        await keeper.keepForeign(stub);
        stub[Symbol.dispose]();
        const kept = [await keeper.pingForeign(), stub.state.alive];
        // Its dup is disposed with the callee's last handle; a stub only used makes none.
        await keeper.dropForeign();
        const used = foreignStub(stub.state);
        const pong = await keeper.useForeign(used);
        used[Symbol.dispose]();
        return [...kept, stub.state.alive, pong];
      })(),
      resource: await (async () => {
        const r = new Resource();
        return [await keeper.hi(r), r.dups];
      })(),
      // A pipelined RpcPromise passed on is its value, not a stub of it.
      pipelined: await keeper.use(keeper.get().foo),
      // A Durable Object stub is refused by storage with workerd's reason.
      stored: await keeper.store(),
      // capnweb (Cloudflare OS's RPC to the browser) knows workerd's stubs by their prototype.
      // RpcStub is the global, as in workerd (also exported by cloudflare:workers).
      prototypes: [
        Object.getPrototypeOf(await keeper.target()) === RpcStub.prototype,
        // A Durable Object's stub is workerd's DurableObject, a Fetcher (ServiceStub), as workerd
        // serve 1.20261217.1 answers: capnweb passes it on by instanceof ServiceStub.
        keeper instanceof ServiceStub && Object.getPrototypeOf(keeper) !== RpcStub.prototype,
        await keeper.prototypeOf(callableTarget()),
        // A plain function's stub stays a function (capnweb passes it as a callback).
        await keeper.prototypeOf(() => 1),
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
        updated: 42,
        foreign: ["pong", 1, 0, "pong"],
        resource: ["hi", 0],
        pipelined: '{"bar":42}',
        stored:
          "DataCloneError: Only ctx.exports.<name>({ props }) stubs and class handles can be stored.",
        prototypes: [true, true, true, false],
      });
    } finally {
      await runtime.close();
    }
  });
});
