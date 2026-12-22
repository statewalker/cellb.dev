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
});
