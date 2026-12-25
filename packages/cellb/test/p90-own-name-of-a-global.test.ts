// A module's own binding of a Workers global's name leaves `globalThis.X` and `self.X` the global,
// as on workerd: a Git client exports a `fetch()` that calls `globalThis.fetch()`, and called itself.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProject, loadProject } from "@statewalker/cellb/node";
import { NodeFilesApi } from "@statewalker/webrun-files-node";
import { expect, test } from "vitest";
import { WORKERS_GLOBAL_NAMES } from "../src/project/workers-global-names.js";

const names = [...WORKERS_GLOBAL_NAMES];
const MODULE = `${names.map((n) => `export function ${n}() { return "own"; }`).join("\n")}
export const own = { ${names.join(", ")} };
export const throughGlobal = () => ({ ${names.map((n) => `${n}: globalThis.${n}`).join(", ")} });
export const throughSelf = () => ({ ${names.map((n) => `${n}: self.${n}`).join(", ")} });
`;
const WORKER = `import { own, throughGlobal, throughSelf } from "./own.js";
const bare = { ${names.join(", ")} };
export default {
  fetch() {
    const g = throughGlobal(), s = throughSelf();
    return Response.json(Object.keys(bare).filter((n) => g[n] !== bare[n] || s[n] !== bare[n] || own[n] === bare[n]));
  },
};
`;

test("globalThis.X is the global where the module declares X, from sources and in a build", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cellb-own-name-"));
  try {
    const files = new NodeFilesApi({ rootDir: dir });
    const write = (path: string, text: string) =>
      files.write(path, [new TextEncoder().encode(text)]);
    await write("/src/own.js", MODULE);
    await write("/src/index.js", WORKER);
    await write(
      "/src/wrangler.json",
      JSON.stringify({ name: "own", main: "index.js", compatibility_date: "2026-12-17" }),
    );
    await buildProject(join(dir, "src"), join(dir, "out"));
    for (const folder of ["src", "out"]) {
      const project = await loadProject(join(dir, folder));
      try {
        const response = await project.fetch(new Request("http://localhost/"));
        expect([folder, await response.json()]).toEqual([folder, []]);
      } finally {
        await project.close();
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
