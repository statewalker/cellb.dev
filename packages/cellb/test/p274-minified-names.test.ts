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
