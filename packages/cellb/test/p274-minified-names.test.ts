import { resolve } from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

// A host that bundles CellB with a minifier (a site's Vite build) renames functions and classes:
// the classes whose names Worker code reads (`constructor.name`, as workerd's give them) must keep
// them. Each case bundles the module minified and loads it.
const src = (path: string) => resolve(import.meta.dirname, "../src", path);

async function minified(entry: string): Promise<Record<string, unknown>> {
  const out = await build({
    stdin: { contents: entry, resolveDir: src("."), loader: "ts" },
    bundle: true,
    minify: true,
    format: "esm",
    platform: "node",
    write: false,
    logLevel: "error",
  });
  const code = Buffer.from(out.outputFiles[0].text).toString("base64");
  return import(`data:text/javascript;base64,${code}`);
}

describe("class names a host's minifier leaves", () => {
  it("workerd's unimplemented importScripts", async () => {
    const m = await minified(
      `export { unimplementedImportScripts } from "./project/workers-import-scripts.ts";`,
    );
    expect((m.unimplementedImportScripts as () => never).name).toBe("importScripts");
  });

  it("workerd's Socket (a connect() socket the internet service refuses)", async () => {
    const m = await minified(
      `export { connectWithin } from "./project/cloudflare-sockets.ts";
       export { workerNetwork } from "./core/network.ts";`,
    );
    const connect = (m.connectWithin as (n: unknown) => (a: string) => object)(
      (m.workerNetwork as () => unknown)(),
    );
    expect(connect("127.0.0.1:1").constructor.name).toBe("Socket");
  });

  it("workerd's Navigator", async () => {
    const m = await minified(`export { Navigator } from "./project/workers-navigator.ts";`);
    const Navigator = m.Navigator as { name: string; prototype: object };
    expect(Navigator.name).toBe("Navigator");
    expect(Object.prototype.toString.call(Object.create(Navigator.prototype))).toBe(
      "[object Navigator]",
    );
  });

  it("the Cache API's Cache and CacheStorage, in V8's messages too", async () => {
    const m = await minified(`export { workerCaches } from "./bindings/cache.ts";`);
    const caches = (m.workerCaches as (b: undefined, r: unknown) => Record<string, unknown>)(
      undefined,
      Response,
    );
    const cache = caches.default as object;
    // V8 names an object by its constructor's own function name (`#<CacheStorage>`), which a
    // minifier renames even when the `name` property is set.
    let message = "";
    try {
      (caches as { default: unknown }).default = 1;
    } catch (e) {
      message = (e as Error).message;
    }
    expect({
      cache: cache.constructor.name,
      caches: caches.constructor.name,
      message,
    }).toEqual({
      cache: "Cache",
      caches: "CacheStorage",
      message: "Cannot assign to read only property 'default' of object '#<CacheStorage>'",
    });
  });

  it("a Workflow binding and its instances (WorkflowImpl, InstanceImpl, WrappedBinding)", async () => {
    const m = await minified(
      `export { WorkflowImpl, InstanceImpl } from "./bindings/workflows.ts";
       export { WrappedBinding } from "./miniflare-compat/shims/workerd-internal.ts";`,
    );
    expect({
      WorkflowImpl: (m.WorkflowImpl as { name: string }).name,
      InstanceImpl: (m.InstanceImpl as { name: string }).name,
      WrappedBinding: (m.WrappedBinding as { name: string }).name,
    }).toEqual({
      WorkflowImpl: "WorkflowImpl",
      InstanceImpl: "InstanceImpl",
      WrappedBinding: "WrappedBinding",
    });
  });

  it("workerd's D1 client (D1Database, D1DatabaseSession, D1PreparedStatement)", async () => {
    // vendor/miniflare/d1-api.js is workerd's d1-api.ts bundled: its classes keep their names only
    // if the vendoring pins them (a minified site answered `env.DB.constructor.name` as "ee").
    const m = await minified(`export { makeD1Binding } from "./miniflare-compat/vendored.ts";`);
    const db = (
      m.makeD1Binding as (env: unknown) => { prepare(query: string): object; withSession(): object }
    )({ fetcher: { fetch: () => Promise.reject(new Error("not called")) } });
    expect({
      database: db.constructor.name,
      session: db.withSession().constructor.name,
      statement: db.prepare("SELECT 1").constructor.name,
    }).toEqual({
      database: "D1Database",
      session: "D1DatabaseSession",
      statement: "D1PreparedStatement",
    });
  });

  it("workerd's event targets (EventTarget, AbortController, AbortSignal, MessageChannel, ErrorEvent)", async () => {
    const m = await minified(
      `import { workerDispatch, workerEventGlobals } from "./core/dispatch-exceptions.ts";
       const d = workerDispatch();
       export const g = workerEventGlobals(() => d);`,
    );
    const g = m.g as Record<string, new (type?: string) => object>;
    const names = ["EventTarget", "AbortController", "AbortSignal", "MessageChannel", "ErrorEvent"];
    expect(Object.fromEntries(names.map((n) => [n, g[n].name]))).toEqual(
      Object.fromEntries(names.map((n) => [n, n])),
    );
    expect(new g.ErrorEvent("error").constructor.name).toBe("ErrorEvent");
  });

  it("node:timers' Timeout and timers/promises' AbortError (statewalker/cellb.dev#582)", async () => {
    const m = await minified(
      `import { nodeGlobalTimers, numberTimers } from "./core/workerd-timers.ts";
       export const timers = nodeGlobalTimers(numberTimers({ setTimeout, setInterval, clearTimeout, clearInterval }));`,
    );
    const timers = m.timers as {
      setTimeout: ((f: () => void, ms: number) => object) & Record<symbol, unknown>;
      clearTimeout(t: object): void;
    };
    const timeout = timers.setTimeout(() => {}, 1000);
    timers.clearTimeout(timeout);
    const wait = timers.setTimeout[Symbol.for("nodejs.util.promisify.custom")] as (
      ms: number,
      value: unknown,
      options: object,
    ) => Promise<unknown>;
    const aborted = (await wait(1, "v", { signal: AbortSignal.abort() }).catch((e) => e)) as Error;
    expect({ timeout: timeout.constructor.name, aborted: aborted.constructor.name }).toEqual({
      timeout: "Timeout",
      aborted: "AbortError",
    });
  });

  it("the bindings' types (KvNamespace, WorkerQueue, R2Bucket, DurableObjectNamespace, DurableObject, DurableObjectId, Fetcher)", async () => {
    const m = await minified(
      `export { WorkerdKvNamespace } from "./bindings/kv-workerd.ts";
       export { WorkerdQueue, queueCompat } from "./bindings/queue-workerd.ts";
       export { asR2Bucket } from "./bindings/r2.ts";
       export { DurableObjectNamespace } from "./core/namespace.ts";
       export { ServiceStub } from "./core/rpc-stub.ts";`,
    );
    const unused = () => {
      throw new Error("not called");
    };
    const kv = new (m.WorkerdKvNamespace as new (s: unknown) => object)(unused);
    const queue = new (m.WorkerdQueue as new (s: unknown, c: unknown) => object)(
      unused,
      (m.queueCompat as () => unknown)(),
    );
    const methods = Object.fromEntries(
      [
        "head",
        "get",
        "put",
        "createMultipartUpload",
        "resumeMultipartUpload",
        "delete",
        "list",
      ].map((k) => [k, unused]),
    );
    const r2 = (m.asR2Bucket as (methods: object) => object)(methods);
    const ns = new (
      m.DurableObjectNamespace as new (
        key: string,
        endpoint: unknown,
      ) => { idFromName(n: string): object; getByName(n: string): object }
    )("p274", () => unused);
    const of = (v: object) => [Object.prototype.toString.call(v), v.constructor.name];
    const ServiceStub = m.ServiceStub as { name: string; prototype: object };
    expect({
      kv: of(kv),
      queue: of(queue),
      r2: of(r2),
      ns: of(ns),
      stub: of(ns.getByName("x")),
      id: of(ns.idFromName("x")),
      fetcher: [ServiceStub.name, ns.getByName("x") instanceof (ServiceStub as never)],
    }).toEqual({
      kv: ["[object KvNamespace]", "KvNamespace"],
      queue: ["[object WorkerQueue]", "WorkerQueue"],
      r2: ["[object R2Bucket]", "R2Bucket"],
      ns: ["[object DurableObjectNamespace]", "DurableObjectNamespace"],
      stub: ["[object DurableObject]", "DurableObject"],
      id: ["[object DurableObjectId]", "DurableObjectId"],
      fetcher: ["Fetcher", true],
    });
  });

  it("the browser's node:async_hooks (AsyncLocalStorage, AsyncResource)", async () => {
    const m = await minified(
      `export { AsyncLocalStorage, AsyncResource } from "./node-compat/async_hooks.ts";`,
    );
    expect({
      AsyncLocalStorage: (m.AsyncLocalStorage as { name: string }).name,
      AsyncResource: (m.AsyncResource as { name: string }).name,
    }).toEqual({ AsyncLocalStorage: "AsyncLocalStorage", AsyncResource: "AsyncResource" });
  });
});
