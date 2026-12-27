// The memory limit of loaded Workers (`worker_loaders[].limits.memory_mb`,
// statewalker/cellb.dev#687), after workerd's src/workerd/server/tests/memory-limits.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadNodeProject, loadProject, nodeSqliteOpener } from "../src/node.js";
import { nodeIsolatedLoader } from "../src/project/node-project.js";

const project = join(import.meta.dirname, "fixtures/loaded-worker-memory");
const OVER = "failed: Worker has exceeded memory limit.";
const running: { close(): Promise<void> }[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const r of running.splice(0)) await r.close();
  vi.restoreAllMocks();
});
async function answer(path: string) {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const loaded = await loadProject(project, { data: mkdtempSync(join(tmpdir(), "cellb-mem-")) });
  running.push(loaded);
  return (await loaded.fetch(new Request(`http://x${path}`))).json();
}

describe("P687 a loaded Worker over its loader's memory limit", () => {
  it.each(["large", "small", "objects", "map", "buffers"])(
    "ends alone in a loop that keeps %s, and its old stub keeps failing",
    async (how) => {
      expect(await answer(`/fill/${how}`)).toEqual({
        counts: [1, 2],
        filled: OVER,
        waiting: OVER,
        fresh: 1,
        old: OVER,
        other: 2,
      });
    },
    30_000,
  );

  it("fails a fetch() too, and a load()ed Worker for good", async () => {
    expect(await answer("/fetch")).toBe(OVER);
    expect(await answer("/load")).toEqual([OVER, OVER]);
  }, 30_000);

  it("ends at the end of the call that keeps too much; garbage does not count", async () => {
    expect(await answer("/retain")).toEqual({
      kept: 40,
      temporary: 100,
      garbage: 20,
      same: 2,
      over: OVER,
      held: 0,
      fresh: 1,
    });
  }, 30_000);

  it("does not count garbage in several Workers at once either", async () => {
    for (let round = 0; round < 4; round++)
      expect(await answer("/together")).toEqual(Array(8).fill(100));
  }, 30_000);

  it.each(["buffer", "loop"])(
    "fails its load when its start is over it (%s); the next get() loads other code",
    async (how) => {
      expect(await answer(`/startup/${how}`)).toEqual([OVER, 1]);
    },
    30_000,
  );

  it("resets the facets of its classes, over their storage, and no other object", async () => {
    expect(await answer("/facets/small")).toEqual({
      before: [[1], [1, 1], [2, 2]],
      filled: OVER,
      after: [[2], [1, 3]],
    });
  }, 30_000);

  it("takes the default of WORKERD_ISOLATE_MEMORY_MB, which an explicit 0 turns off", async () => {
    expect(await answer("/default")).toEqual([100, 100]);
    vi.stubEnv("WORKERD_ISOLATE_MEMORY_MB", "64");
    expect(await answer("/default")).toEqual([OVER, 100]);
    vi.stubEnv("WORKERD_ISOLATE_MEMORY_MB", "3585");
    expect(await answer("/default")).toEqual([
      "failed: WORKERD_ISOLATE_MEMORY_MB (3585) cannot exceed 3584 MiB.",
      100,
    ]);
  }, 30_000);

  it.each([
    [3585, "cannot exceed 3584 MiB"],
    [1.5, "must be a whole number"],
    [-1, "must be a whole number"],
  ])("refuses a limit of %s", async (memory_mb, why) => {
    const dir = mkdtempSync(join(tmpdir(), "cellb-mem-"));
    writeFileSync(join(dir, "index.js"), "export default {};");
    writeFileSync(
      join(dir, "wrangler.json"),
      JSON.stringify({
        name: "x",
        main: "index.js",
        worker_loaders: [{ binding: "LOADER", limits: { memory_mb } }],
      }),
    );
    await expect(loadProject(dir)).rejects.toThrow(
      `worker_loaders binding "LOADER" limits.memory_mb (${memory_mb}) ${why}`,
    );
  });

  it("is reported where the host applies none", async () => {
    const loaded = await loadNodeProject(project, {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
      isolatedModules: undefined, // loaded code in the project's realm, as in a browser without isolateScript
    });
    const warnings = loaded.warnings.filter((w) => w.includes("memory_mb"));
    await loaded.runtime.close();
    expect(warnings).toEqual([
      'worker_loaders binding "LOADER" sets limits.memory_mb (64), which this host does not apply: its loaded Workers have no memory limit of their own.',
    ]);
  });
});

describe("P687 dispose()", () => {
  it("stops a loop Node 24's V8 unrolls", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const load = nodeIsolatedLoader() as ReturnType<typeof nodeIsolatedLoader> & {
      close(): Promise<void>;
    };
    const ctl = new AbortController();
    const module = (await load(
      "loop",
      {
        compatibilityDate: "2026-01-01",
        mainModule: "m.js",
        modules: {
          "m.js":
            "export default { fetch() { let last; for (;;) last = new Array(1000).fill(1.5); } }",
        },
      },
      undefined,
      ctl.signal,
    )) as { default: { fetch(req: Request): Promise<unknown> } };
    const run = module.default.fetch(new Request("http://x/")).catch((e: Error) => e.message);
    await new Promise((r) => setTimeout(r, 500));
    ctl.abort(new Error("disposed"));
    expect(await run).toBe("disposed");
    await load.close(); // answers once its thread has ended
  }, 20_000);
});
