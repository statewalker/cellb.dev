/// <reference lib="webworker" />
// A project running in a worker, whose `runtime.moves` the page drives (statewalker-root#1219).
// A move's bytes cross to the test as base64.
import type { MovedObjects } from "@statewalker/cellb";
import { loadProject } from "@statewalker/cellb/browser";

const scope = self as unknown as DedicatedWorkerGlobalScope;
let project: Awaited<ReturnType<typeof loadProject>>;

type Wire = Omit<MovedObjects, "objects"> & {
  objects: { files: { name: string; sha256: string; bytes: string }[] }[];
};
const toWire = (m: MovedObjects) => ({
  ...m,
  objects: m.objects.map((o) => ({
    ...o,
    files: o.files.map((f) => ({
      ...f,
      bytes: btoa(Array.from(f.bytes, (c) => String.fromCharCode(c)).join("")),
    })),
  })),
});
const fromWire = (m: Wire) =>
  ({
    ...m,
    objects: m.objects.map((o) => ({
      ...o,
      files: o.files.map((f) => ({
        ...f,
        bytes: Uint8Array.from(atob(f.bytes), (c) => c.charCodeAt(0)),
      })),
    })),
  }) as unknown as MovedObjects;

// biome-ignore lint/suspicious/noExplicitAny: the test's own calls
const ops: Record<string, (...args: any[]) => Promise<unknown>> = {
  load: async (
    url: string,
    data: string,
    { cells, ...options }: { cells?: [name: string, base64: string][] } = {},
  ) => {
    const files = cells?.map(([name, bytes]): [string, Uint8Array] => [
      name,
      Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0)),
    ]);
    project = await loadProject(url, {
      data,
      format: "workerd",
      closeGraceMs: 100,
      ...(files ? { importCells: { files } } : {}),
      ...options,
    });
  },
  close: () => project.close(),
  call: async (path: string, args: unknown[]) =>
    (
      await project.fetch(
        new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(args) }),
      )
    ).json(),
  stop: async (id, objects, options) =>
    toWire(await project.runtime.moves.stop(id, objects, options)),
  receive: (moved: Wire) => project.runtime.moves.receive(fromWire(moved)),
  handOver: (id) => project.runtime.moves.handOver(id),
  open: (id) => project.runtime.moves.open(id),
  cancel: (id) => project.runtime.moves.cancel(id),
  takeBack: (id) => project.runtime.moves.takeBack(id),
  // The pool of a facet no object of this host numbered, as CellB 0.33 left them.
  orphan: async (name: string) => {
    await (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create: true });
  },
  pools: async () => {
    const root = (await navigator.storage.getDirectory()) as unknown as {
      keys(): AsyncIterable<string>;
    };
    const names: string[] = [];
    for await (const name of root.keys()) names.push(name);
    return names;
  },
  get: async (id) => project.runtime.moves.get(id),
};

scope.addEventListener("message", async (e) => {
  const port = e.ports[0] as MessagePort;
  try {
    port.postMessage({ value: await ops[e.data.op](...e.data.args) });
  } catch (err) {
    port.postMessage({ error: String((err as Error)?.message ?? err) });
  }
});
