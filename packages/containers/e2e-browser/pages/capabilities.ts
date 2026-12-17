// ctx.container's `capabilities` in Chromium (statewalker/statewalker-root#424): a Wasmer and a
// Lifo engine, each in a Web Worker, their guests' files served by this page (serveHostFiles),
// where the FilesApis, the fetch capability and the rpc services live. The same guests as in Node
// (test/fixtures/capability-guests.ts).
import { CAPABILITIES_HOST, type Container } from "@statewalker/cellb/container";
import { readText, writeText } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { createContainer } from "../../src/container.ts";
import { HostMounts, serveHostFiles } from "../../src/files/bridge.ts";
import { connectEngine } from "../../src/rpc.ts";
import { volumeContainerEngine } from "../../src/volumes.ts";
import { capabilityGuests } from "../../test/fixtures/capability-guests.ts";

const WORKERS: Record<string, URL> = {
  wasmer: new URL("./engine-worker.ts", import.meta.url),
  lifo: new URL("./isolated-lifo-worker.ts", import.meta.url),
};

/** An engine in a Web Worker, mounting FilesApis this page serves. */
function engineIn(runtime: string) {
  const worker = new Worker(WORKERS[runtime], { type: "module" });
  const engine = new MessageChannel();
  const files = new MessageChannel();
  const mounts = new HostMounts();
  serveHostFiles(files.port1, mounts);
  worker.postMessage({ engine: engine.port2, files: files.port2 }, [engine.port2, files.port2]);
  return {
    mounts,
    engine: volumeContainerEngine(connectEngine(engine.port1), { mounts }),
    stop: () => worker.terminate(),
  };
}

const out = async (c: Container, argv: string[]) => {
  const r = await c.exec(argv);
  return (r.stdout.trim() || r.stderr.trim()) as string;
};

async function capabilities(runtime: string) {
  const guest = capabilityGuests[runtime];
  const { engine, mounts, stop } = engineIn(runtime);
  try {
    const supported = createContainer(engine, guest.image).capabilities;

    // files: a writable mount and a read-only layer rooted at one of its folders
    const work = new MemFilesApi();
    await writeText(work, "/in.txt", "hello from the host");
    const ops: string[] = [];
    const recorded = new Proxy(work, {
      get(target, key) {
        const value = (target as unknown as Record<PropertyKey, unknown>)[key];
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          ops.push(`${String(key)} ${args[0]}`);
          return value.apply(target, args);
        };
      },
    });
    const lib = new MemFilesApi();
    await writeText(lib, "/pkg/mod.txt", "a layer");
    const c1 = createContainer(engine, guest.image);
    await c1.start({
      capabilities: {
        files: [
          { path: "/data", files: recorded },
          { path: "/lib", files: lib, root: "/pkg", readOnly: true },
        ],
      },
    });
    const mounted = mounts.size;
    const files = await out(c1, guest.files);
    await c1.destroy();
    await new Promise((r) => setTimeout(r, 50));

    // fetch
    const seen: string[] = [];
    const c2 = createContainer(engine, guest.image);
    await c2.start({
      capabilities: {
        fetch: {
          async fetch(req: Request) {
            seen.push(`${req.method} ${req.url}`);
            return new Response(`gateway saw ${req.method} ${req.url}`);
          },
        },
      },
    });
    const http = await out(c2, guest.request("http://example.org/a?x=1"));
    const https = await out(c2, guest.request("https://api.example.com/b", "POST", "hi"));
    await c2.destroy();

    // none
    const c3 = createContainer(engine, guest.image);
    await c3.start({ capabilities: {} });
    const none = await out(c3, guest.request("http://example.org/"));
    const noneTls = await out(c3, guest.request("https://example.org/"));
    await c3.destroy();

    // rpc
    const c4 = createContainer(engine, guest.image);
    await c4.start({ capabilities: { rpc: { math: { add: (a: number, b: number) => a + b } } } });
    const rpc = await out(c4, guest.rpc("/math/add", "[2, 3]"));
    const rpcTls = await out(
      c4,
      guest.request(`https://${CAPABILITIES_HOST}/math/add`, "POST", "[1, 1]"),
    );
    const rpcHidden = await out(c4, guest.rpc("/math/constructor", "[]"));
    const rpcOther = await out(c4, guest.request("http://example.org/"));
    await c4.destroy();

    return {
      supported,
      mounted,
      released: mounts.size,
      files: JSON.parse(files),
      written: await readText(work, "/out.txt"),
      ops,
      layerUnchanged: !(await lib.exists("/pkg/x.txt")) && !(await lib.exists("/x.txt")),
      http,
      https,
      seen,
      none,
      noneTls,
      rpc,
      rpcTls,
      rpcHidden,
      rpcOther,
    };
  } finally {
    stop();
  }
}

/** The capabilities project (test/fixtures/capabilities-project, built) in a cellb worker. */
function capabilitiesProject(runtime: string) {
  const w = new Worker(new URL("./capabilities-cellb-worker.ts", import.meta.url), {
    type: "module",
  });
  const channel = new MessageChannel();
  const done = new Promise<unknown>((resolve) => {
    channel.port1.onmessage = (e) => resolve(e.data);
  });
  w.postMessage({ runtime }, [channel.port2]);
  return done.finally(() => w.terminate());
}

Object.assign(window, {
  __capabilities: capabilities,
  __capabilitiesProject: capabilitiesProject,
});
