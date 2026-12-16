// ctx.container starts from an image commit, on the Wasmer and Lifo engines (statewalker/
// statewalker-root#817): the image's composed FilesApi is mounted read-only at its `mountPath`,
// its config fills the ContainerSpec (`cmd` appended to `entrypoint`), and a write from the guest
// fails with EROFS. Each engine runs in a worker; the image's files are served from this thread
// through the shared-memory bridge (serveHostFiles), as cellb's hosts run them.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContainer } from "@statewalker/cellb/container";
import { loadProject } from "@statewalker/cellb/node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ContainerEngine } from "../src/engine.ts";
import { HostMounts } from "../src/files/bridge.ts";
import { type ImageSource, imageContainerEngine } from "../src/images/index.ts";
import { runtimes, workerEngine } from "./fixtures/image-runtimes.ts";
import { type BuiltImage, buildTestImages } from "./fixtures/test-images.ts";

let images: BuiltImage[];
let source: ImageSource;
beforeAll(async () => {
  ({ images, source } = await buildTestImages());
});

for (const rt of runtimes) {
  describe(`images on ${rt.name}`, () => {
    const mounts = new HostMounts();
    let worker: ReturnType<typeof workerEngine>;
    let engine: ContainerEngine;
    let opened = 0;
    let closed = 0;

    beforeAll(() => {
      worker = workerEngine(rt.fixture, mounts);
      engine = imageContainerEngine(worker.engine, {
        mounts,
        // the git repository's images (gitImages), counting opens and closes
        images: async (commit) => {
          const image = await source(commit);
          opened++;
          return { ...image, close: () => void closed++ };
        },
      });
    });
    afterAll(async () => {
      await worker?.close();
    });

    const imageOf = () => {
      const image = images.find((i) => i.name === rt.image);
      if (!image) throw new Error(`no test image ${rt.image}`);
      return image;
    };

    it("mounts the composed files read-only at mountPath: reads work, a write fails (EROFS)", async () => {
      const c = createContainer(engine, { packages: [], image: imageOf().commit });
      await c.start();
      try {
        const r = await c.exec(rt.probe);
        expect(r.exitCode, r.stderr).toBe(0);
        expect(JSON.parse(r.stdout)).toEqual({
          hello: "hello from the top layer\n",
          // the lower layer's removed.txt is hidden by the upper layer's whiteout; no marker shows
          list: ["hello.txt", "lib", "serve"],
          lib: "from the base layer\n",
          write: rt.readOnlyErrno,
          mkdir: rt.readOnlyErrno,
        });
      } finally {
        await c.destroy();
      }
    });

    it("starts the image's entrypoint with its cmd appended, its env and its packages", async () => {
      const image = imageOf();
      const c = createContainer(engine, { packages: [], image: image.commit });
      await c.start();
      try {
        await c.waitForPort(8080, 60_000);
        const res = await c.getTcpPort(8080).fetch("http://container/argv");
        const body = (await res.json()) as { argv: string[]; env: string | null };
        // the interpreter's own argv[0] differs per runtime: compare what follows the script
        expect(body.argv.slice(-3)).toEqual(["/app/serve", "--greeting", "hi"]);
        expect(body.env).toBe("from-image");
      } finally {
        await c.destroy();
      }
    });

    it("refuses a commit that is not an image (a layer commit) and starts nothing", async () => {
      const before = mounts.size;
      const c = createContainer(engine, { packages: [], image: imageOf().layers[0] });
      await expect(c.start()).rejects.toThrow();
      expect(c.running).toBe(false);
      expect(mounts.size).toBe(before);
    });

    it("releases the image's mount when the container goes", async () => {
      const before = mounts.size;
      const c = createContainer(engine, { packages: [], image: imageOf().commit });
      await c.start();
      expect(mounts.size).toBe(before + 1);
      await c.destroy();
      await new Promise((r) => setTimeout(r, 50));
      expect(mounts.size).toBe(before);
      expect(closed).toBe(opened);
    });

    it("ctx.container of a project's class starts from the image commit its manifest names", async () => {
      const dir = mkdtempSync(join(tmpdir(), "cellb-image-"));
      writeFileSync(
        join(dir, "index.js"),
        `import { DurableObject } from "cloudflare:workers";
         export class Runner extends DurableObject {
           async fetch(req) {
             const c = this.ctx.container;
             if (!c.running) { await c.start(); await c.waitForPort(8080, 60000); }
             return c.getTcpPort(8080).fetch(req.url);
           }
         }
         export default { fetch: (req, env) => env.RUNNER.getByName("a").fetch(req) };`,
      );
      writeFileSync(
        join(dir, "wrangler.json"),
        JSON.stringify({
          name: "image-project",
          main: "index.js",
          compatibility_date: "2026-01-01",
          durable_objects: { bindings: [{ name: "RUNNER", class_name: "Runner" }] },
          migrations: [{ tag: "v1", new_sqlite_classes: ["Runner"] }],
          containers: [{ class_name: "Runner", image: "./Dockerfile" }],
          cellb: { containers: { Runner: { image: imageOf().commit } } },
        }),
      );
      const project = await loadProject(dir, { containers: engine });
      try {
        expect(project.unsupported).toEqual([]);
        const body = (await (await project.fetch(new Request("http://localhost/argv"))).json()) as {
          argv: string[];
          env: string;
        };
        expect(body.argv.slice(-3)).toEqual(["/app/serve", "--greeting", "hi"]);
        expect(body.env).toBe("from-image");
      } finally {
        await project.close();
      }
    });
  });
}
