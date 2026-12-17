// ctx.container's `capabilities` (statewalker/statewalker-root#424): the light container's init
// shape, `{ files, fetch, rpc }`, mapped onto a container. `files` become FilesApi volumes the
// engine mounts, `fetch` the intercepts of all HTTP and HTTPS, `rpc` one intercepted hostname
// (CAPABILITIES_HOST) whose paths name a service and a method. Outside Cloudflare's API, so it is
// feature-detected (`container.capabilities`). The engine here is a fake; the Wasmer and Lifo
// runs are in packages/containers (test/capabilities.test.ts, e2e-browser/capabilities.spec.ts).
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import {
  CAPABILITIES_HOST,
  type ContainerEngine,
  type ContainerHandle,
  type ContainerSpec,
  createContainer,
  type OutboundIntercept,
} from "../src/container.js";

/** An engine recording each start's spec; its handles intercept unless `intercepts` is false. */
function engineWith(opts: { volumes?: boolean; intercepts?: boolean } = {}) {
  const starts: ContainerSpec[] = [];
  const added: OutboundIntercept[] = [];
  const engine: ContainerEngine = {
    running: 0,
    ...(opts.volumes ? { volumes: true } : {}),
    ...(opts.intercepts === false ? {} : { checkIntercept: async () => {} }),
    async start(spec) {
      starts.push(spec);
      let running = true;
      let exit!: (r: { exitCode: number; reason: string }) => void;
      const exited = new Promise<{ exitCode: number; reason: string }>((r) => {
        exit = r;
      });
      const handle: ContainerHandle = {
        get running() {
          return running;
        },
        monitor: () => exited,
        waitForPort: async () => {},
        fetch: async () => new Response("ok"),
        connect: () => ({
          readable: new ReadableStream(),
          writable: new WritableStream(),
          close() {},
        }),
        exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        signal: async () => {},
        destroy: async () => {
          running = false;
          exit({ exitCode: 137, reason: "terminated" });
        },
        ...(opts.intercepts === false
          ? {}
          : { intercept: async (rule: OutboundIntercept) => void added.push(rule) }),
      };
      return handle;
    },
    async close() {},
  };
  return { engine, starts, added };
}

const fetcher = (name: string) => ({ name, fetch: async () => new Response(name) });
const named = (rules: OutboundIntercept[] | undefined) =>
  (rules ?? []).map((r) => `${r.kind} ${r.addr} ${(r.fetcher as { name?: string }).name ?? "rpc"}`);

/** The rpc intercept of a spec: what the guest's requests to CAPABILITIES_HOST reach. */
const rpcOf = (spec: ContainerSpec) => {
  const rule = spec.intercepts?.find((r) => r.addr === CAPABILITIES_HOST && r.kind === "http");
  if (!rule) throw new Error("no rpc intercept");
  return rule.fetcher;
};
const call = (spec: ContainerSpec, path: string, init: RequestInit = {}) =>
  rpcOf(spec).fetch(new Request(`http://${CAPABILITIES_HOST}${path}`, { method: "POST", ...init }));

describe("ctx.container capabilities: feature detection", () => {
  it("lists what the engine can map: files with volumes, fetch and rpc with intercepts", () => {
    expect(
      createContainer(engineWith({ volumes: true }).engine, { packages: [] }).capabilities,
    ).toEqual(["files", "fetch", "rpc"]);
    expect(createContainer(engineWith().engine, { packages: [] }).capabilities).toEqual([
      "fetch",
      "rpc",
    ]);
    expect(
      createContainer(engineWith({ intercepts: false }).engine, { packages: [] }).capabilities,
    ).toEqual([]);
  });

  it("refuses a capability the engine cannot map, and starts nothing", async () => {
    const { engine, starts } = engineWith({ intercepts: false });
    const c = createContainer(engine, { packages: [] });
    await expect(
      c.start({ capabilities: { files: [{ path: "/data", files: new MemFilesApi() }] } }),
    ).rejects.toThrow(/files/);
    await expect(c.start({ capabilities: { fetch: fetcher("gw") } })).rejects.toThrow(/fetch/);
    await expect(c.start({ capabilities: { rpc: { kv: {} } } })).rejects.toThrow(/rpc/);
    expect(starts).toHaveLength(0);
    expect(c.running).toBe(false);
  });
});

describe("ctx.container capabilities: files", () => {
  it("each files mount reaches the engine as a FilesApi volume", async () => {
    const { engine, starts } = engineWith({ volumes: true });
    const c = createContainer(engine, { packages: [] });
    const work = new MemFilesApi();
    const lib = new MemFilesApi();
    await c.start({
      capabilities: {
        files: [
          { path: "/data", files: work },
          { path: "/layers/lib", files: lib, root: "/site-packages", readOnly: true },
        ],
      },
    });
    expect(starts[0].volumes).toEqual([
      { path: "/data", files: work },
      { path: "/layers/lib", files: lib, root: "/site-packages", readOnly: true },
    ]);
    await c.destroy();
  });

  it("a mount needs an absolute path and a FilesApi", async () => {
    const c = createContainer(engineWith({ volumes: true }).engine, { packages: [] });
    await expect(
      c.start({ capabilities: { files: [{ path: "data", files: new MemFilesApi() }] } }),
    ).rejects.toThrow(TypeError);
    await expect(
      c.start({ capabilities: { files: [{ path: "/data", files: {} as never }] } }),
    ).rejects.toThrow(TypeError);
  });
});

describe("ctx.container capabilities: network", () => {
  it("without fetch or rpc there is no network: no intercept, no internet", async () => {
    const { engine, starts } = engineWith();
    const c = createContainer(engine, { packages: [] });
    await c.start({ capabilities: {} });
    expect(starts[0].intercepts).toBeUndefined();
    expect(starts[0].enableInternet).toBe(false);
    await c.destroy();
  });

  it("fetch takes all HTTP and HTTPS", async () => {
    const { engine, starts } = engineWith();
    const c = createContainer(engine, { packages: [] });
    await c.start({ capabilities: { fetch: fetcher("gw") } });
    expect(named(starts[0].intercepts)).toEqual(["http * gw", "https * gw"]);
    expect(starts[0].enableInternet).toBe(false);
    await c.destroy();
  });

  it("capabilities and enableInternet do not go together: the network is the fetch capability", async () => {
    const { engine, starts } = engineWith();
    const c = createContainer(engine, { packages: [] });
    await expect(
      c.start({ enableInternet: true, capabilities: { fetch: fetcher("gw") } }),
    ).rejects.toThrow(/enableInternet/);
    expect(starts).toHaveLength(0);
  });

  it("rpc goes before the intercepts the object registered, fetch after them", async () => {
    const { engine, starts } = engineWith();
    const c = createContainer(engine, { packages: [] });
    await c.interceptOutboundHttp("api.test", fetcher("own"));
    await c.start({ capabilities: { fetch: fetcher("gw"), rpc: { kv: {} } } });
    expect(named(starts[0].intercepts)).toEqual([
      `http ${CAPABILITIES_HOST} rpc`,
      `https ${CAPABILITIES_HOST} rpc`,
      "http api.test own",
      "http * gw",
      "https * gw",
    ]);
    expect(starts[0].env?.CAPABILITIES_URL).toBe(`http://${CAPABILITIES_HOST}`);
    await c.destroy();
  });

  it("the object's own catch-all is kept: fetch does not replace it", async () => {
    const { engine, starts } = engineWith();
    const c = createContainer(engine, { packages: [] });
    await c.interceptAllOutboundHttp(fetcher("own"));
    await c.start({ capabilities: { fetch: fetcher("gw") } });
    expect(named(starts[0].intercepts)).toEqual(["http * own", "https * gw"]);
    await c.destroy();
  });

  it("capabilities go only to the start that starts the container: a running or starting one refuses them", async () => {
    const { engine, starts } = engineWith();
    const c = createContainer(engine, { packages: [] });
    const first = c.start();
    await expect(c.start({ capabilities: { fetch: fetcher("gw") } })).rejects.toThrow(/already/);
    await first;
    await expect(c.start({ capabilities: {} })).rejects.toThrow(/already/);
    await c.start(); // without capabilities: as on Cloudflare, a running container is started
    expect(starts).toHaveLength(1);
    expect(starts[0].intercepts).toBeUndefined();
    await c.destroy();
  });

  it("a start's capabilities hold for that container only, not for the next start", async () => {
    const { engine, starts } = engineWith();
    const c = createContainer(engine, { packages: [] });
    await c.start({ capabilities: { fetch: fetcher("gw") } });
    await c.destroy();
    await c.start();
    expect(starts[1].intercepts).toBeUndefined();
    await c.destroy();
  });

  it("an engine whose handle cannot intercept does not run a container given fetch", async () => {
    const { engine } = engineWith();
    // claims intercepts (checkIntercept) but its handles have no intercept()
    const start = engine.start.bind(engine);
    engine.start = async (spec) => {
      const { intercept: _, ...h } = await start(spec);
      return h as ContainerHandle;
    };
    const c = createContainer(engine, { packages: [] });
    await expect(c.start({ capabilities: { fetch: fetcher("gw") } })).rejects.toThrow(
      /cannot intercept/,
    );
    expect(c.running).toBe(false);
  });
});

describe("ctx.container capabilities: rpc", () => {
  class Counter {
    n = 0;
    add(by: number) {
      this.n += by;
      return { n: this.n };
    }
    async fail() {
      throw new RangeError("too far");
    }
  }

  it("POST /<name>/<method> with a JSON array of arguments calls the service", async () => {
    const { engine, starts } = engineWith();
    const counter = new Counter();
    const c = createContainer(engine, { packages: [] });
    await c.start({ capabilities: { rpc: { counter } } });
    const res = await call(starts[0], "/counter/add", { body: "[2]" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: { n: 2 } });
    expect(counter.n).toBe(2);
    // the same service object, call after call
    expect(await (await call(starts[0], "/counter/add", { body: "[3]" })).json()).toEqual({
      result: { n: 5 },
    });
    await c.destroy();
  });

  it("an error the service throws comes back as 500 with its name and message", async () => {
    const { engine, starts } = engineWith();
    const c = createContainer(engine, { packages: [] });
    await c.start({ capabilities: { rpc: { counter: new Counter() } } });
    const res = await call(starts[0], "/counter/fail", { body: "[]" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: { name: "RangeError", message: "too far" } });
    await c.destroy();
  });

  it("nothing but the services' own methods is reachable", async () => {
    const { engine, starts } = engineWith();
    const counter = new Counter();
    const c = createContainer(engine, { packages: [] });
    await c.start({ capabilities: { rpc: { counter } } });
    const status = async (path: string, init?: RequestInit) =>
      (await call(starts[0], path, { body: "[]", ...init })).status;
    expect(await status("/other/add")).toBe(404); // no such service
    expect(await status("/counter/missing")).toBe(404); // no such method
    expect(await status("/counter/n")).toBe(404); // a field, not a method
    expect(await status("/counter/constructor")).toBe(404);
    expect(await status("/counter/toString")).toBe(404); // Object.prototype
    expect(await status("/counter/__proto__")).toBe(404);
    expect(await status("/counter/then")).toBe(404);
    expect(await status("/counter/add/extra")).toBe(404);
    expect(await status("/counter")).toBe(404);
    expect(await status("/toString/call")).toBe(404); // a name of the map's prototype
    expect(await status("/counter/add", { method: "GET", body: undefined })).toBe(405);
    expect(await status("/counter/add", { body: "{}" })).toBe(400); // not an array
    expect(await status("/counter/add", { body: "not json" })).toBe(400);
    expect(counter.n).toBe(0);
    await c.destroy();
  });

  it("a service name is a plain identifier", async () => {
    const c = createContainer(engineWith().engine, { packages: [] });
    await expect(c.start({ capabilities: { rpc: { "a/b": {} } } })).rejects.toThrow(TypeError);
    await expect(c.start({ capabilities: { rpc: { kv: null as never } } })).rejects.toThrow(
      TypeError,
    );
  });
});
