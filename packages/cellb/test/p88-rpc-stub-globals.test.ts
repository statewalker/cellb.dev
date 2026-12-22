import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { RpcTarget, WorkerEntrypoint } from "../src/core/durable-object.js";
import { entrypointStub } from "../src/core/handles.js";
import { RpcProperty, RpcStub, ServiceStub } from "../src/core/rpc-stub.js";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";
import { serviceBinding } from "../src/project/service-bindings.js";

// statewalker/cellb.dev#282: workerd's RPC globals, as js-rpc-test.js (loopbackJsRpcTarget) uses
// them: new RpcStub(target) over an RpcTarget, a plain object, a function or a Proxy; calls
// return RpcPromises, properties are RpcPropertys; dispose and dup(); instanceof across cellb's
// own stubs (a service binding is a ServiceStub).

const WORKER = `
import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
class MyCounter extends RpcTarget {
  constructor(i) { super(); this.i = i; this.disposed = false; }
  increment(n) { this.i += n; return this.i; }
  fetch(a, b, c) { return this.i + " " + a + " " + b + " " + c; }
  [Symbol.dispose]() { this.disposed = true; }
}
export class MyService extends WorkerEntrypoint {
  add(a, b) { return a + b; }
}
const settle = (p) => Promise.resolve(p).then((v) => ["ok", v], (e) => [e.name, e.message]);
export default {
  async fetch(request, env) {
    const out = {};
    const counter = new MyCounter(4);
    const stub = new RpcStub(counter);
    out.calls = [await stub.increment(5), await stub.increment(7), await stub.fetch(true, 123, "baz")];
    out.kinds = [
      stub instanceof RpcStub,
      stub.increment instanceof RpcProperty,
      stub.increment(1) instanceof RpcPromise,
      env.MyService instanceof ServiceStub,
      counter instanceof RpcStub,
    ];
    const dup = stub.dup();
    stub[Symbol.dispose]();
    out.afterDispose = await settle(stub.increment(2));
    out.dupStillWorks = await dup.increment(1);
    out.disposedBeforeLast = counter.disposed;
    dup[Symbol.dispose]();
    await new Promise((r) => setTimeout(r, 0)); // its own dispose runs after release, as on workerd
    out.disposedAfterLast = counter.disposed;
    out.plain = await new RpcStub({ sum(a, b) { return a + b; } }).sum(12, 34);
    const func = (a, b) => a + b;
    func.ownProperty = "hello";
    const fstub = new RpcStub(func);
    out.func = [await fstub(12, 34), await fstub.ownProperty];
    out.proxy = await new RpcStub(new Proxy(new MyCounter(4), {})).increment(5);
    out.service = await env.MyService.add(2, 3);
    return Response.json(out);
  },
};`;

describe("P88 workerd's RPC globals: RpcStub, RpcPromise, RpcProperty, ServiceStub", () => {
  it("behave as js-rpc-test's loopbackJsRpcTarget expects", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p88-"));
    writeFileSync(join(dir, "worker.js"), WORKER);
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "p88",
        main: "worker.js",
        compatibility_date: "2026-01-01",
        services: [{ binding: "MyService", service: "p88", entrypoint: "MyService" }],
      }),
    );
    const { runtime } = await loadNodeProject(dir, {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
    });
    try {
      expect(await (await runtime.fetch(new Request("http://w/"))).json()).toEqual({
        calls: [9, 16, "16 true 123 baz"],
        kinds: [true, true, true, true, false],
        afterDispose: ["Error", "RPC stub used after being disposed."],
        dupStillWorks: 18,
        disposedBeforeLast: false,
        disposedAfterLast: true,
        plain: 46,
        func: [46, "hello"],
        proxy: 9,
        service: 5,
      });
    } finally {
      await runtime.close();
    }
  }, 30_000);

  it("an RpcTarget a call returns reaches the caller as a stub, with dup()", async () => {
    // workerd's jsrpc-pipelined-trace-test: `(await svc.getCounter()).dup()` (statewalker/cellb.dev#282)
    class Counter extends RpcTarget {
      n = 0;
      add(x: number) {
        this.n += x;
        return this.n;
      }
    }
    const counter = new Counter();
    // A class's methods, as workerd's CounterService (a plain object's take exactly one argument).
    class CounterService extends WorkerEntrypoint {
      getCounter() {
        return counter;
      }
    }
    const svc = entrypointStub(CounterService, {}, {});
    const got = await svc.getCounter();
    expect(got).not.toBe(counter);
    expect(got instanceof RpcStub).toBe(true);
    expect(await got.add(5)).toBe(5);
    expect(await got.dup().add(2)).toBe(7);
    expect(await svc.getCounter().add(1)).toBe(8); // pipelined, before the result resolves
    // A nested property path reads through the stub, pipelined or on the resolved stub.
    class Nested extends RpcTarget {
      a = { b: 42, c: { twice: (x: number) => x * 2 } };
    }
    class Maker extends WorkerEntrypoint {
      make() {
        return new Nested();
      }
    }
    const nested = entrypointStub(Maker, {}, {});
    expect(await nested.make().a.b).toBe(42);
    expect(await (await nested.make()).a.b).toBe(42);
    expect(await (await nested.make()).a.c.twice(4)).toBe(8);
  });

  it("a binding to another project is a ServiceStub too, with RpcProperty methods", () => {
    const binding = serviceBinding({ binding: "OTHER", service: "other" }, {
      resolve: async () => ({ kind: "unavailable", reason: "not here" }),
    } as never) as Record<string, unknown>;
    expect(binding instanceof ServiceStub).toBe(true);
    expect(binding.add instanceof RpcProperty).toBe(true);
    expect(binding instanceof RpcStub).toBe(true);
  });
});
