// workerd has `URLPattern` at every date and `Temporal` from 2026-12-01 (`temporal`; `no_temporal`
// turns it off) (statewalker/cellb.dev#584). Worker code gets the host's `URLPattern`, else
// (Node.js 22) a polyfill, in a project loaded from its sources, in a `cellb build` folder and in
// a Worker a Worker Loader loads, without the host realm getting one; its flags leave out the
// host's `Temporal` (Chromium's: Node.js has none). The conformance scenarios
// `global-url-pattern`, `global-temporal` and `global-temporal-early` check the same against
// workerd serve.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProject, loadProject } from "@statewalker/cellb/node";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { NodeFilesApi } from "@statewalker/webrun-files-node";
import { describe, expect, test } from "vitest";
import { hiddenGlobalsOf, workerGlobalsFlagsOf } from "../src/project/worker-globals-flags.js";

const encoder = new TextEncoder();
const MATCHES = `export default {
  fetch() {
    const match = new URLPattern({ pathname: "/books/:id" }).exec("https://example.com/books/123");
    return Response.json({
      type: typeof URLPattern,
      viaGlobal: globalThis.URLPattern === URLPattern,
      groups: match?.pathname.groups,
    });
  },
};
`;
const SEEN = { type: "function", viaGlobal: true, groups: { id: "123" } };
const CONFIG = { name: "p", main: "index.js", compatibility_date: "2026-12-17" };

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

describe("URLPattern on Node", () => {
  const hostHas = typeof (globalThis as { URLPattern?: unknown }).URLPattern;

  test("a project loaded from its sources", async () => {
    expect(await answer(await loadProject(await sources(MATCHES)))).toEqual(SEEN);
    // The host realm keeps what it had (Node.js 22: none).
    expect(typeof (globalThis as { URLPattern?: unknown }).URLPattern).toBe(hostHas);
  });

  test("a cellb build folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cellb-url-pattern-"));
    try {
      const files = new NodeFilesApi({ rootDir: dir });
      await files.write("/src/index.js", [encoder.encode(MATCHES)]);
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
          modules: { "main.js": ${JSON.stringify(MATCHES)} },
        }));
        return worker.getEntrypoint().fetch("http://w/");
      },
    };`;
    const config = { ...CONFIG, worker_loaders: [{ binding: "LOADER" }] };
    expect(await answer(await loadProject(await sources(loader, config)))).toEqual(SEEN);
  }, 30_000);
});

describe("Temporal by the project's flags", () => {
  const hidden = (date: string, flags: string[] = []) =>
    "Temporal" in
    hiddenGlobalsOf(workerGlobalsFlagsOf({ compatibility_date: date, compatibility_flags: flags }));

  test("left out before 2026-12-01 and with no_temporal, kept from that date", () => {
    expect(hidden("2026-11-30")).toBe(true);
    expect(hidden("2026-12-01")).toBe(false);
    expect(hidden("2026-12-17", ["no_temporal"])).toBe(true);
    expect(hidden("2026-11-30", ["temporal"])).toBe(false);
  });
});
