// `self` is the Worker's global scope, as on workerd (statewalker/cellb.dev#581): the global
// object itself, `self.self` and `globalThis.self` too, on Node as in a browser worker, in a
// project loaded from its sources, in a `cellb build` folder and in a Worker a Worker Loader
// loads (its own isolate). The conformance scenario `global-self` checks it against workerd serve.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProject, loadProject } from "@statewalker/cellb/node";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { NodeFilesApi } from "@statewalker/webrun-files-node";
import { describe, expect, test } from "vitest";

const encoder = new TextEncoder();
const SEES_SELF = `export default {
  fetch() {
    return Response.json({
      type: typeof self,
      isGlobal: typeof self !== "undefined" && self === globalThis,
      selfSelf: typeof self !== "undefined" && self.self === self,
      globalSelf: typeof self !== "undefined" && globalThis.self === self,
    });
  },
};
`;
const SEEN = { type: "object", isGlobal: true, selfSelf: true, globalSelf: true };
const CONFIG = { name: "self", main: "index.js", compatibility_date: "2026-12-17" };

async function sources(worker: string, config: object = CONFIG) {
  const files = new MemFilesApi();
  await files.write("/index.js", [encoder.encode(worker)]);
  await files.write("/wrangler.json", [encoder.encode(JSON.stringify(config))]);
  return files;
}

async function answer(project: Awaited<ReturnType<typeof loadProject>>): Promise<unknown> {
  try {
    const response = await project.fetch(new Request("http://localhost/"));
    return response.status === 200 ? await response.json() : await response.text();
  } finally {
    await project.close();
  }
}

describe("self, the Worker's global scope, on Node", () => {
  test("a project loaded from its sources", async () => {
    expect(await answer(await loadProject(await sources(SEES_SELF)))).toEqual(SEEN);
  });

  test("a cellb build folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cellb-self-"));
    try {
      const files = new NodeFilesApi({ rootDir: dir });
      await files.write("/src/index.js", [encoder.encode(SEES_SELF)]);
      await files.write("/src/wrangler.json", [encoder.encode(JSON.stringify(CONFIG))]);
      await buildProject(join(dir, "src"), join(dir, "out"));
      expect(await answer(await loadProject(join(dir, "out")))).toEqual(SEEN);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a Worker a Worker Loader loads", async () => {
    const loader = `export default {
      async fetch(request, env) {
        const worker = env.LOADER.get("w", () => ({
          compatibilityDate: "2026-12-17",
          mainModule: "main.js",
          modules: { "main.js": ${JSON.stringify(SEES_SELF)} },
        }));
        return worker.getEntrypoint().fetch("http://w/");
      },
    };`;
    const config = { ...CONFIG, worker_loaders: [{ binding: "LOADER" }] };
    expect(await answer(await loadProject(await sources(loader, config)))).toEqual(SEEN);
  }, 30_000);
});
