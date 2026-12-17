// ctx.container's `capabilities` on the Wasmer and Lifo engines in Node (statewalker/
// statewalker-root#424): `files` as FilesApi mounts (volumeContainerEngine), `fetch` and `rpc`
// through the outbound intercepts. Each engine runs in a worker of its own, its guests' files
// served from this thread (the shared-memory bridge), as cellb's hosts run them. Chromium:
// e2e-browser/capabilities.spec.ts.
import { fileURLToPath } from "node:url";
import { CAPABILITIES_HOST, type Container, createContainer } from "@statewalker/cellb/container";
import { loadProject } from "@statewalker/cellb/node";
import type { FilesApi } from "@statewalker/webrun-files";
import { readText, writeText } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ContainerEngine } from "../src/engine.ts";
import { HostMounts } from "../src/files/bridge.ts";
import { volumeContainerEngine } from "../src/volumes.ts";
import { capabilityGuests, projectScripts } from "./fixtures/capability-guests.ts";
import { runtimes, workerEngine } from "./fixtures/image-runtimes.ts";

/** A FilesApi that records each call it gets: `<method> <path>`. */
function recording(files: FilesApi) {
  const ops: string[] = [];
  const api = new Proxy(files, {
    get(target, key) {
      const value = (target as unknown as Record<PropertyKey, unknown>)[key];
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        ops.push(`${String(key)} ${args[0]}`);
        return value.apply(target, args);
      };
    },
  });
  return { api, ops };
}

const out = async (c: Container, argv: string[]) => {
  const r = await c.exec(argv);
  return (r.stdout.trim() || r.stderr.trim()) as string;
};

/** A fetcher answering with what it saw. */
const gateway = () => {
  const seen: string[] = [];
  return {
    seen,
    async fetch(req: Request) {
      seen.push(`${req.method} ${req.url}`);
      return new Response(`gateway saw ${req.method} ${req.url}`);
    },
  };
};

for (const rt of runtimes) {
  const guest = capabilityGuests[rt.name];
  describe(`ctx.container capabilities on ${rt.name}`, () => {
    const mounts = new HostMounts();
    let worker: ReturnType<typeof workerEngine>;
    let engine: ContainerEngine;
    beforeAll(() => {
      worker = workerEngine(rt.fixture, mounts);
      engine = volumeContainerEngine(worker.engine, { mounts });
    });
    afterAll(async () => {
      await worker?.close();
    });

    it("lists files, fetch and rpc as what it can map", () => {
      expect(createContainer(engine, guest.image).capabilities).toEqual(["files", "fetch", "rpc"]);
    });

    it("files: the guest sees each mount, and each operation goes through its FilesApi", async () => {
      const work = new MemFilesApi();
      await writeText(work, "/in.txt", "hello from the host");
      const { api, ops } = recording(work);
      const lib = new MemFilesApi();
      await writeText(lib, "/pkg/mod.txt", "a layer");
      await writeText(lib, "/secret.txt", "above the root");
      const before = mounts.size;
      const c = createContainer(engine, guest.image);
      await c.start({
        capabilities: {
          files: [
            { path: "/data", files: api },
            { path: "/lib", files: lib, root: "/pkg", readOnly: true },
          ],
        },
      });
      try {
        expect(mounts.size).toBe(before + 2);
        const got = JSON.parse(await out(c, guest.files));
        expect(got).toEqual({
          in: "hello from the host",
          list: ["in.txt", "out.txt"],
          lib: "a layer",
          libWrite: rt.readOnlyErrno,
        });
        // written through the capability, not into the guest's own disk
        expect(await readText(work, "/out.txt")).toBe("written by the guest");
        expect(ops).toContain("read /in.txt");
        expect(ops).toContain("write /out.txt");
        expect(ops.some((op) => op.startsWith("list /"))).toBe(true);
        // the read-only layer was not changed, and its root kept the rest of it out of sight
        expect(await lib.exists("/pkg/x.txt")).toBe(false);
        expect(await lib.exists("/x.txt")).toBe(false);
      } finally {
        await c.destroy();
      }
      await new Promise((r) => setTimeout(r, 50));
      expect(mounts.size).toBe(before); // released with the container
    });

    it("fetch: the guest's HTTP and HTTPS, to any host, go to the fetch capability", async () => {
      const gw = gateway();
      const c = createContainer(engine, guest.image);
      await c.start({ capabilities: { fetch: gw } });
      try {
        expect(await out(c, guest.request("http://example.org/a?x=1"))).toBe(
          "200 gateway saw GET http://example.org/a?x=1",
        );
        expect(await out(c, guest.request("https://api.example.com/b", "POST", "hi"))).toBe(
          "200 gateway saw POST https://api.example.com/b",
        );
        expect(gw.seen).toHaveLength(2);
      } finally {
        await c.destroy();
      }
    });

    it("fetch is the fallback: an intercept the object registers after start() takes its host", async () => {
      const gw = gateway();
      const c = createContainer(engine, guest.image);
      await c.start({ capabilities: { fetch: gw } });
      try {
        await c.interceptOutboundHttp("api.example.com", {
          fetch: async () => new Response("own"),
        });
        expect(await out(c, guest.request("http://api.example.com/"))).toBe("200 own");
        expect(await out(c, guest.request("http://example.org/"))).toBe(
          "200 gateway saw GET http://example.org/",
        );
      } finally {
        await c.destroy();
      }
    });

    it("without a fetch capability the guest has no network", async () => {
      const c = createContainer(engine, guest.image);
      await c.start({ capabilities: {} });
      try {
        expect(await out(c, guest.request("http://example.org/"))).toMatch(/^ERR/);
        expect(await out(c, guest.request("https://example.org/"))).toMatch(/^ERR/);
      } finally {
        await c.destroy();
      }
    });

    it("rpc: a service is reachable at its intercepted hostname, and nothing else is", async () => {
      const calls: unknown[][] = [];
      const c = createContainer(engine, guest.image);
      await c.start({
        capabilities: {
          rpc: {
            math: {
              add(a: number, b: number) {
                calls.push([a, b]);
                return a + b;
              },
            },
          },
        },
      });
      try {
        expect(await out(c, guest.rpc("/math/add", "[2, 3]"))).toBe('200 {"result":5}');
        expect(
          await out(c, guest.request(`https://${CAPABILITIES_HOST}/math/add`, "POST", "[1, 1]")),
        ).toBe('200 {"result":2}');
        expect(await out(c, guest.rpc("/math/constructor", "[]"))).toMatch(/^404 /);
        expect(await out(c, guest.rpc("/other/add", "[]"))).toMatch(/^404 /);
        // no other host: rpc opens no network
        expect(await out(c, guest.request("http://example.org/"))).toMatch(/^ERR/);
        expect(calls).toEqual([
          [2, 3],
          [1, 1],
        ]);
      } finally {
        await c.destroy();
      }
    });
  });
}

describe("a Durable Object starts its container with capabilities", () => {
  const mounts = new HostMounts();
  const dir = fileURLToPath(new URL("./fixtures/capabilities-project", import.meta.url));
  for (const rt of runtimes) {
    it(`on ${rt.name}: the guest works on the cell's files, its rpc and its gateway`, async () => {
      const worker = workerEngine(rt.fixture, mounts);
      const project = await loadProject(dir, {
        containers: volumeContainerEngine(worker.engine, { mounts }),
      });
      try {
        expect(project.unsupported).toEqual([]);
        const { cls, argv } = projectScripts[rt.name];
        const res = await project.fetch(
          new Request(`http://localhost/?class=${cls}`, {
            method: "POST",
            body: JSON.stringify({ argv }),
          }),
        );
        const body = (await res.json()) as {
          exitCode: number;
          stdout: string;
          stderr: string;
          capabilities: string[];
          out: string;
          ops: string[];
        };
        expect(body.exitCode, body.stderr).toBe(0);
        expect(body.stdout.trim()).toBe("done");
        expect(body.capabilities).toEqual(["files", "fetch", "rpc"]);
        expect(body.out).toBe("from the cell | a | gateway saw GET https://example.org/x");
        expect(body.ops).toContain("read /in.txt");
        expect(body.ops).toContain("write /out.txt");
      } finally {
        await project.close();
        await worker.close();
      }
    });
  }
});
