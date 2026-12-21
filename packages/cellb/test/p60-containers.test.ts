// ctx.container in the core: objects of a `containers` class get Cloudflare's container API, on
// the container engine the host provides (Wasmer in @statewalker/cellb-containers; a fake here).
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ContainerEngine,
  ContainerHandle,
  ContainerSpec,
  OutboundIntercept,
} from "../src/container.js";
import { createContainer } from "../src/container.js";
import { createCellRuntime, DurableObject, filesApiChangeLog } from "../src/index.js";
import { buildProject, loadNodeProject, nodeSqliteOpener } from "../src/node.js";
import { MemoryLeases } from "./memory-lease.js";

/**
 * An engine whose containers answer HTTP with what they were started with (or with what `answer`
 * gives).
 */
function fakeEngine(
  delays: { startMs?: number; execMs?: number } = {},
  answer?: (req: Request) => Response | undefined,
) {
  const starts: ContainerSpec[] = [];
  const destroyed: string[] = [];
  let live = 0;
  const engine: ContainerEngine = {
    get running() {
      return live;
    },
    async start(spec) {
      starts.push(spec);
      if (delays.startMs) await new Promise((r) => setTimeout(r, delays.startMs));
      live++;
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
        fetch: async (_port, req) =>
          answer?.(req) ??
          Response.json({
            path: new URL(req.url).pathname,
            env: spec.env,
            files: spec.files,
            label: spec.label,
          }),
        connect: () => ({
          readable: new ReadableStream(),
          writable: new WritableStream(),
          close() {},
        }),
        exec: async (argv) => {
          if (delays.execMs) await new Promise((r) => setTimeout(r, delays.execMs));
          return { exitCode: 0, stdout: argv.join(" "), stderr: "" };
        },
        signal: async () => {},
        destroy: async () => {
          if (!running) return;
          running = false;
          live--;
          destroyed.push(spec.label ?? "");
          exit({ exitCode: 137, reason: "terminated" });
        },
      };
      return handle;
    },
    async close() {},
  };
  return { engine, starts, destroyed };
}

class Runner extends DurableObject {
  async fetch(req: Request) {
    const c = (this.ctx as any).container;
    if (!c) return new Response("no container", { status: 500 });
    const url = new URL(req.url);
    if (url.pathname === "/timeout") {
      c.setInactivityTimeout(Number(url.searchParams.get("ms")));
      return new Response("ok");
    }
    if (!c.running) await c.start({ env: { CELL: this.ctx.id.name } });
    return c.getTcpPort(8080).fetch(`http://container${url.pathname}`);
  }
}
let openGate!: () => void;
const gated = new Promise<void>((r) => (openGate = r));
/** Starts its container after a gate the test opens: an event still running when the lease goes. */
class Slow extends DurableObject {
  async fetch(req: Request) {
    const c = (this.ctx as any).container;
    if (new URL(req.url).pathname === "/wait") await gated;
    if (!c.running) await c.start({ env: { CELL: this.ctx.id.name } });
    return new Response("ok");
  }
}
class Plain extends DurableObject {
  async fetch() {
    return Response.json({
      hasContainer: "container" in this.ctx && (this.ctx as any).container !== undefined,
    });
  }
}

const image = {
  packages: ["python/python"],
  entrypoint: ["python", "/workspace/s.py"],
  files: { "s.py": "print(1)" },
};

let closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers) await c();
  closers = [];
});

function runtimeWith(engine: ContainerEngine) {
  const runtime = createCellRuntime({
    worker: {
      Runner,
      Plain,
      default: {
        fetch: (req: Request, env: any) => {
          const url = new URL(req.url);
          const ns = url.searchParams.get("class") === "plain" ? env.PLAIN : env.RUNNER;
          return ns.getByName(url.searchParams.get("name") ?? "a").fetch(req);
        },
      },
    },
    durableObjects: { RUNNER: { className: "Runner" }, PLAIN: { className: "Plain" } },
    openSql: nodeSqliteOpener(),
    containers: { engine, images: { Runner: image } },
  });
  closers.push(() => runtime.close());
  return runtime;
}

describe("ctx.container (createCellRuntime)", () => {
  it("objects of a container class get ctx.container on the host's engine; others do not", async () => {
    const { engine, starts } = fakeEngine();
    const runtime = runtimeWith(engine);
    const r = await (await runtime.fetch(new Request("http://x/hello?name=alpha"))).json();
    expect(r).toEqual({
      path: "/hello",
      env: { CELL: "alpha" },
      files: image.files,
      label: "alpha",
    });
    expect(starts[0]).toMatchObject({ packages: image.packages, entrypoint: image.entrypoint });
    expect(await (await runtime.fetch(new Request("http://x/?class=plain"))).json()).toEqual({
      hasContainer: false,
    });
  });

  it("each cell has its own container, and keeps it across its object's instances", async () => {
    const { engine, starts } = fakeEngine();
    const runtime = runtimeWith(engine);
    await runtime.fetch(new Request("http://x/?name=alpha"));
    await runtime.fetch(new Request("http://x/?name=beta"));
    await runtime.fetch(new Request("http://x/?name=alpha"));
    expect(starts.map((s) => s.label)).toEqual(["alpha", "beta"]);
  });

  it("close() destroys the runtime's containers", async () => {
    const { engine, destroyed } = fakeEngine();
    const runtime = createCellRuntime({
      worker: {
        Runner,
        default: { fetch: (req: Request, env: any) => env.RUNNER.getByName("a").fetch(req) },
      },
      durableObjects: { RUNNER: { className: "Runner" } },
      openSql: nodeSqliteOpener(),
      containers: { engine, images: { Runner: image } },
    });
    await runtime.fetch(new Request("http://x/"));
    await runtime.close();
    expect(destroyed).toEqual(["a"]);
  });

  it("a container with no call for its inactivity timeout is destroyed", async () => {
    const { engine, destroyed } = fakeEngine();
    const runtime = runtimeWith(engine);
    await runtime.fetch(new Request("http://x/?name=idle"));
    await runtime.fetch(new Request("http://x/timeout?name=idle&ms=60"));
    await new Promise((r) => setTimeout(r, 150));
    expect(destroyed).toEqual(["idle"]);
  });
});

describe("containers in a project (wrangler `containers` + `cellb.containers`)", () => {
  function project(withImage: boolean) {
    const dir = mkdtempSync(join(tmpdir(), "cellb-containers-"));
    mkdirSync(join(dir, "app"));
    writeFileSync(join(dir, "app", "server.py"), "print('hello from a file')");
    writeFileSync(
      join(dir, "index.js"),
      `import { DurableObject } from "cloudflare:workers";
       export class Runner extends DurableObject {
         async fetch(req) {
           const c = this.ctx.container;
           if (!c) return new Response("no container", { status: 500 });
           if (!c.running) await c.start();
           return c.getTcpPort(8080).fetch(req.url);
         }
       }
       export default { fetch: (req, env) => env.RUNNER.getByName("a").fetch(req) };`,
    );
    writeFileSync(
      join(dir, "wrangler.json"),
      JSON.stringify({
        name: "containers-test",
        main: "index.js",
        compatibility_date: "2026-01-01",
        durable_objects: { bindings: [{ name: "RUNNER", class_name: "Runner" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["Runner"] }],
        containers: [{ class_name: "Runner", image: "./Dockerfile" }],
        ...(withImage && {
          cellb: {
            containers: {
              Runner: {
                packages: ["python/python"],
                files: { "server.py": "./app/server.py", "inline.txt": "inline" },
                entrypoint: ["python", "/workspace/server.py"],
              },
            },
          },
        }),
      }),
    );
    return dir;
  }

  it("runs a container class when the host has an engine and the class an image; file references are read", async () => {
    const { engine, starts } = fakeEngine();
    const { runtime, unsupported } = await loadNodeProject(project(true), {
      openSql: nodeSqliteOpener(),
      files: undefined as never,
      containers: engine,
    });
    closers.push(() => runtime.close());
    expect(unsupported.filter((u) => u.startsWith("containers"))).toEqual([]);
    const r = await (await runtime.fetch(new Request("http://x/hi"))).json();
    expect(r.path).toBe("/hi");
    expect(starts[0].files).toEqual({
      "server.py": "print('hello from a file')",
      "inline.txt": "inline",
    });
  });

  it("passes an app image (cellb.containers.<class>.image, a commit id) to the engine", async () => {
    const dir = project(true);
    const cfg = JSON.parse(readFileSync(join(dir, "wrangler.json"), "utf8"));
    const commit = "0123456789abcdef0123456789abcdef01234567";
    cfg.cellb.containers.Runner = { image: commit, env: { MODE: "class" } };
    writeFileSync(join(dir, "wrangler.json"), JSON.stringify(cfg));
    const { engine, starts } = fakeEngine();
    const { runtime, unsupported } = await loadNodeProject(dir, {
      openSql: nodeSqliteOpener(),
      files: undefined as never,
      containers: engine,
    });
    closers.push(() => runtime.close());
    expect(unsupported.filter((u) => u.startsWith("containers"))).toEqual([]);
    await runtime.fetch(new Request("http://x/hi"));
    // the engine (imageContainerEngine in @statewalker/cellb-containers) opens the image
    expect(starts[0]).toMatchObject({ image: commit, packages: [], env: { MODE: "class" } });
  });

  it("still reports a container class without an image, or without an engine", async () => {
    const noImage = await loadNodeProject(project(false), {
      openSql: nodeSqliteOpener(),
      files: undefined as never,
      containers: fakeEngine().engine,
    });
    closers.push(() => noImage.runtime.close());
    expect(noImage.unsupported.join()).toMatch(/containers\[Runner\].*cellb\.containers/);
    const noEngine = await loadNodeProject(project(true), {
      openSql: nodeSqliteOpener(),
      files: undefined as never,
    });
    closers.push(() => noEngine.runtime.close());
    expect(noEngine.unsupported.join()).toMatch(/containers\[Runner\].*engine/);
  });

  it("a file reference outside the project, or a file that is not text, is refused", async () => {
    const outside = project(true);
    const cfg = JSON.parse(readFileSync(join(outside, "wrangler.json"), "utf8"));
    cfg.cellb.containers.Runner.files = { "secret.txt": "../../etc/hostname" };
    writeFileSync(join(outside, "wrangler.json"), JSON.stringify(cfg));
    await expect(
      loadNodeProject(outside, { openSql: nodeSqliteOpener(), files: undefined as never }),
    ).rejects.toThrow(/outside the project/);

    const binary = project(true);
    writeFileSync(join(binary, "app", "server.py"), new Uint8Array([0xff, 0xfe, 0x00, 0x80]));
    await expect(
      loadNodeProject(binary, { openSql: nodeSqliteOpener(), files: undefined as never }),
    ).rejects.toThrow(/not UTF-8 text/);
  });

  it("cellb build puts the image's files into the built wrangler.json", async () => {
    const out = mkdtempSync(join(tmpdir(), "cellb-containers-built-"));
    await buildProject(project(true), out);
    const built = JSON.parse(readFileSync(join(out, "wrangler.json"), "utf8"));
    expect(built.cellb.containers.Runner.files).toEqual({
      "server.py": "print('hello from a file')",
      "inline.txt": "inline",
    });
  });
});

describe("createContainer: lifecycle edges", () => {
  it("a destroy() while start() is pending destroys what the start brings up", async () => {
    const { engine, destroyed } = fakeEngine({ startMs: 40 });
    const c = createContainer(engine, { ...image, label: "racy" });
    const started = c.start().catch((e: Error) => e);
    await c.destroy();
    expect(String(await started)).toMatch(/destroyed while it started/);
    expect(c.running).toBe(false);
    expect(engine.running).toBe(0);
    expect(destroyed).toEqual(["racy"]);
  });

  it("a call still running is activity: the inactivity timer waits for it", async () => {
    const { engine, destroyed } = fakeEngine({ execMs: 150 });
    const c = createContainer(engine, { ...image, label: "busy" });
    await c.start();
    c.setInactivityTimeout(50);
    const r = await c.exec(["sleep"]); // 150 ms, three timeouts long
    expect(r.exitCode).toBe(0);
    expect(destroyed).toEqual([]);
    await new Promise((res) => setTimeout(res, 120));
    expect(destroyed).toEqual(["busy"]);
  });

  it("calls on a stopped container reject (no synchronous throw)", async () => {
    const { engine } = fakeEngine();
    const c = createContainer(engine, image);
    for (const call of [
      () => c.signal(15),
      () => c.monitor(),
      () => c.exec(["x"]),
      () => c.waitForPort(1),
    ]) {
      let p: Promise<unknown> | undefined;
      expect(() => {
        p = call();
      }).not.toThrow();
      await expect(p).rejects.toThrow(/not running/);
    }
  });

  it("a refused start (a closing runtime) rejects and starts nothing", async () => {
    const { engine, starts } = fakeEngine();
    const c = createContainer(engine, image, { refuse: () => "the runtime is closing" });
    await expect(c.start()).rejects.toThrow(/the runtime is closing/);
    expect(starts).toEqual([]);
  });
});

// A port's fetch() is workerd's Fetcher (a ServiceStub): it follows a redirect the container
// answers as every Fetcher does (fetchThrough, statewalker/cellb.dev#532).
describe("createContainer: a port's fetch() is a Fetcher's", () => {
  it("follows the redirects the container answers, as its request's mode asks", async () => {
    const seen: string[] = [];
    const { engine } = fakeEngine({}, (req) => {
      const path = new URL(req.url).pathname;
      seen.push(`${req.method} ${path} ${req.redirect}`);
      return path === "/to"
        ? new Response(null, { status: 302, headers: { location: "/echo" } })
        : undefined;
    });
    const c = createContainer(engine, image);
    await c.start();
    const port = c.getTcpPort(8080);
    const res = await port.fetch("http://container/to");
    expect([res.status, res.url, res.redirected]).toEqual([200, "http://container/echo", true]);
    expect(((await res.json()) as { path: string }).path).toBe("/echo");
    expect(seen).toEqual(["GET /to manual", "GET /echo manual"]);
    expect((await port.fetch("http://container/to", { redirect: "manual" })).status).toBe(302);
    await c.destroy();
  });
});

// A cell's container belongs to the node that owns the cell (statewalker/cellb.dev#225). Under
// ownership (a fleet), a node that loses a cell while it keeps running (its lease fenced after a
// pause or a partition) used to keep the cell's container until its inactivity timeout, while the
// new owner started one of its own: two containers for one cell.
describe("ctx.container under ownership: the container lives with the cell's lease", () => {
  function owned(engine: ContainerEngine) {
    const leases = new MemoryLeases();
    const runtime = createCellRuntime({
      worker: {
        Runner,
        default: {
          fetch: (req: Request, env: any) =>
            env.RUNNER.getByName(new URL(req.url).searchParams.get("name") ?? "a").fetch(req),
        },
      },
      durableObjects: { RUNNER: { className: "Runner" } },
      openSql: nodeSqliteOpener(),
      storage: { ...filesApiChangeLog(new MemFilesApi()), ownership: leases.for("A") },
      containers: { engine, images: { Runner: image } },
    });
    closers.push(() => runtime.close());
    return { runtime, leases };
  }

  it("a node that loses the cell's lease while it keeps running destroys the cell's container", async () => {
    const { engine, starts, destroyed } = fakeEngine();
    const { runtime, leases } = owned(engine);
    await (await runtime.fetch(new Request("http://x/?name=alpha"))).text();
    expect(starts).toHaveLength(1);
    leases.partition("A"); // A stays up, but the cell is no longer its own
    for (let i = 0; i < 50 && !destroyed.length; i++) await new Promise((r) => setTimeout(r, 10));
    expect(destroyed).toEqual(["alpha"]);
  });

  it("an event still running when the lease goes cannot start the cell's container again", async () => {
    const { engine, starts, destroyed } = fakeEngine();
    const leases = new MemoryLeases();
    const runtime = createCellRuntime({
      worker: {
        Slow,
        default: { fetch: (req: Request, env: any) => env.SLOW.getByName("alpha").fetch(req) },
      },
      durableObjects: { SLOW: { className: "Slow" } },
      openSql: nodeSqliteOpener(),
      storage: { ...filesApiChangeLog(new MemFilesApi()), ownership: leases.for("A") },
      containers: { engine, images: { Slow: image } },
    });
    closers.push(() => runtime.close());
    await (await runtime.fetch(new Request("http://x/go"))).text();
    const inflight = runtime.fetch(new Request("http://x/wait"));
    await new Promise((r) => setTimeout(r, 20));
    leases.partition("A");
    for (let i = 0; i < 50 && !destroyed.length; i++) await new Promise((r) => setTimeout(r, 10));
    openGate();
    await inflight.catch(() => {}); // refused or failed: not started again
    expect(starts).toHaveLength(1);
    expect(engine.running).toBe(0);
  });

  it("a cell that stays on its node keeps its container across its object's instances", async () => {
    const { engine, starts, destroyed } = fakeEngine();
    const { runtime } = owned(engine);
    await (await runtime.fetch(new Request("http://x/?name=alpha"))).text();
    expect(runtime.hibernateIdle(0)).toBe(1); // its instance goes; the node keeps the cell
    await (await runtime.fetch(new Request("http://x/?name=alpha"))).text();
    expect(starts).toHaveLength(1);
    expect(destroyed).toEqual([]);
  });
});

describe("createContainer: outbound intercepts", () => {
  /** fakeEngine's handles, with intercept() (recording what it gets) unless `canIntercept` is false. */
  function interceptingEngine(canIntercept = true) {
    const base = fakeEngine();
    const live: string[] = [];
    const engine: ContainerEngine = {
      get running() {
        return base.engine.running;
      },
      close: () => base.engine.close(),
      async start(spec) {
        const h = await base.engine.start(spec);
        if (!canIntercept) return h;
        return {
          ...h,
          running: h.running,
          intercept: async (r) => void live.push(`${r.kind} ${r.addr}`),
        } as ContainerHandle;
      },
    };
    return { engine, starts: base.starts, destroyed: base.destroyed, live };
  }
  const fetcher = (name: string) => ({ name, fetch: async () => new Response(name) });

  it("intercepts registered before start() go with the spec; later ones go to the running container", async () => {
    const { engine, starts, live } = interceptingEngine();
    const c = createContainer(engine, { packages: [] });
    await c.interceptOutboundHttp("api.test", fetcher("one"));
    await c.interceptOutboundHttp("API.test", fetcher("two")); // the same address: replaced
    await c.interceptAllOutboundHttp(fetcher("all"));
    await c.start();
    expect(
      starts[0].intercepts?.map((r) => [
        r.kind,
        r.addr,
        (r.fetcher as unknown as { name: string }).name,
      ]),
    ).toEqual([
      ["http", "API.test", "two"],
      ["http", "*", "all"],
    ]);
    await c.interceptOutboundHttps("secure.test", fetcher("tls"));
    expect(live).toEqual(["https secure.test"]);
    // they hold for the container's next start too
    await c.destroy();
    await c.start();
    expect(starts[1].intercepts?.map((r) => `${r.kind} ${r.addr}`)).toEqual([
      "http API.test",
      "http *",
      "https secure.test",
    ]);
    await c.destroy();
  });

  it("an engine that cannot intercept fails the start, and its container does not keep running", async () => {
    const { engine, destroyed } = interceptingEngine(false);
    const c = createContainer(engine, { packages: [], label: "plain" });
    await c.interceptOutboundHttp("api.test", fetcher("one"));
    await expect(c.start()).rejects.toThrow(/cannot intercept/);
    expect(destroyed).toEqual(["plain"]);
    expect(c.running).toBe(false);
    // without intercepts, the same engine starts it
    const d = createContainer(engine, { packages: [] });
    await d.start();
    await expect(d.interceptOutboundHttp("api.test", fetcher("one"))).rejects.toThrow(
      /cannot intercept/,
    );
    await d.destroy();
  });

  it("an intercept the engine refuses is refused when registered, and not kept", async () => {
    const { engine, starts } = interceptingEngine();
    const checked: OutboundIntercept[] = [];
    engine.checkIntercept = async (rule) => {
      checked.push(rule as OutboundIntercept);
      if (rule.kind === "https") throw new Error("no TLS here");
    };
    const c = createContainer(engine, { packages: [] });
    await expect(c.interceptOutboundHttps("api.test", fetcher("tls"))).rejects.toThrow(
      "no TLS here",
    );
    await c.interceptOutboundHttp("api.test", fetcher("plain"));
    await c.start();
    expect(starts[0].intercepts?.map((r) => `${r.kind} ${r.addr}`)).toEqual(["http api.test"]);
    expect(checked.map((r) => r.kind)).toEqual(["https", "http"]);
    await c.destroy();
  });

  it("an intercept needs an address and a fetcher", async () => {
    const c = createContainer(interceptingEngine().engine, { packages: [] });
    await expect(c.interceptOutboundHttp("", fetcher("x"))).rejects.toThrow(TypeError);
    await expect(c.interceptOutboundHttp("a.test", {} as never)).rejects.toThrow(TypeError);
  });
});
