/// <reference lib="webworker" />
// A cellb node in a worker running the capabilities project (test/fixtures/capabilities-project,
// built by cellb build): its Durable Object starts ctx.container with files, fetch and rpc. The
// engine (Wasmer or Lifo) runs in a nested worker; the cell's FilesApi is served from here.
import { loadProject } from "@statewalker/cellb/browser";
import { HostMounts, serveHostFiles } from "../../src/files/bridge.ts";
import { connectEngine } from "../../src/rpc.ts";
import { volumeContainerEngine } from "../../src/volumes.ts";
import { projectScripts } from "../../test/fixtures/capability-guests.ts";

const WORKERS: Record<string, URL> = {
  wasmer: new URL("./engine-worker.ts", import.meta.url),
  lifo: new URL("./isolated-lifo-worker.ts", import.meta.url),
};

self.addEventListener("message", async (e: MessageEvent) => {
  const reply = (v: unknown) => (e.ports[0] as MessagePort).postMessage(v);
  const runtime = e.data.runtime as string;
  const worker = new Worker(WORKERS[runtime], { type: "module" });
  try {
    const engine = new MessageChannel();
    const files = new MessageChannel();
    const mounts = new HostMounts();
    serveHostFiles(files.port1, mounts);
    worker.postMessage({ engine: engine.port2, files: files.port2 }, [engine.port2, files.port2]);
    const project = await loadProject(new URL("/built/capabilities/", location.href).href, {
      data: `e2e-capabilities-${Date.now()}`,
      containers: volumeContainerEngine(connectEngine(engine.port1), { mounts }),
    });
    try {
      const { cls, argv } = projectScripts[runtime];
      const res = await project.fetch(
        new Request(`http://localhost/?class=${cls}`, {
          method: "POST",
          body: JSON.stringify({ argv }),
        }),
      );
      reply({ unsupported: project.unsupported, body: await res.json() });
    } finally {
      await project.close();
    }
  } catch (err) {
    reply({ error: String((err as Error)?.stack ?? err) });
  } finally {
    worker.terminate();
  }
});
