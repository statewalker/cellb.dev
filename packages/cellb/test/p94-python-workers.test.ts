/**
 * P94: Python Workers. workerd runs them only from config.capnp (the `python_workers` flag and
 * Pyodide); `workerd serve` with a wrangler config bundles with esbuild and refuses a `.py` main
 * ("No loader is configured for \".py\" files"). CellB has no Pyodide runtime: it refuses such a
 * Python main module up front with a message that says so, rather than with a bundler error.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";

function project(main: string, flags: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "p94-"));
  writeFileSync(
    join(dir, main),
    main.endsWith(".py")
      ? "from workers import WorkerEntrypoint, Response\nclass Default(WorkerEntrypoint):\n    async def fetch(self, request):\n        return Response('hi')\n"
      : "export default { fetch() { return new Response('hi'); } };",
  );
  writeFileSync(
    join(dir, "wrangler.json"),
    JSON.stringify({
      name: "py",
      main,
      compatibility_date: "2026-12-01",
      compatibility_flags: flags,
    }),
  );
  return dir;
}

const load = (dir: string) =>
  loadNodeProject(dir, { openSql: nodeSqliteOpener(undefined), files: new MemFilesApi() });

describe("P94 Python Workers", () => {
  it("refuses a Python main module, naming what to use instead", async () => {
    await expect(load(project("main.py", ["python_workers"]))).rejects.toThrow(
      /main\.py is a Python Worker: CellB does not run Python Workers/,
    );
    await expect(load(project("main.py", []))).rejects.toThrow(/Python Worker/);
  });

  it("runs a JavaScript Worker whatever its python_workers flag says", async () => {
    const p = await load(project("index.js", ["python_workers"]));
    expect(await (await p.runtime.fetch(new Request("http://x/"))).text()).toBe("hi");
    await p.runtime.close();
  });
});
