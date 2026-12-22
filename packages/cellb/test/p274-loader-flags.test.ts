import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";

// statewalker/cellb.dev#274: code a Worker Loader loads follows its own date and flags, not the
// loading Worker's. conformance/projects/loader-flags, replayed by P09 and P73 in loaded Workers'
// threads (the Node host's default), runs here in the project's realm too (`isolatedModules`
// undefined: nodeModuleLoader), against workerd's answers (conformance/golden-workerd).
const PROJECT = join(__dirname, "../conformance/projects/loader-flags");

interface Step {
  request: string;
  status: number;
  body: unknown;
}

function golden(name: string): Step[] {
  const file = join(__dirname, `../conformance/golden-workerd/${name}.json`);
  return (JSON.parse(readFileSync(file, "utf8")) as { transcript: Step[] }).transcript;
}

describe("P274 code a Worker Loader loads gets the Node.js modules of its own flags (#595)", () => {
  it.each([
    ["in its own thread", {}],
    ["in the project's realm", { isolatedModules: undefined }],
  ])(
    "%s",
    async (_, where) => {
      const p = await loadNodeProject(PROJECT, {
        openSql: nodeSqliteOpener(),
        files: new MemFilesApi(),
        ...where,
      });
      try {
        const steps = golden("loader-node-modules");
        for (const step of steps) {
          const path = step.request.split(" ")[1];
          const res = await p.runtime.fetch(new Request(`http://w${path}`));
          expect({ request: step.request, status: res.status, body: await res.json() }).toEqual({
            request: step.request,
            status: step.status,
            body: step.body,
          });
        }
      } finally {
        await p.runtime.close();
      }
      // Each route starts a loaded Worker: in a thread, an isolate of its own, built cold.
    },
    30_000,
  );
});

describe("P274 code a Worker Loader loads follows its own dispatch and binding flags (#600)", () => {
  it.each([
    ["in its own thread", {}],
    ["in the project's realm", { isolatedModules: undefined }],
  ])(
    "%s",
    async (_, where) => {
      const p = await loadNodeProject(PROJECT, {
        openSql: nodeSqliteOpener(),
        files: new MemFilesApi(),
        ...where,
      });
      try {
        for (const step of golden("loader-own-flags")) {
          const path = step.request.split(" ")[1];
          const res = await p.runtime.fetch(new Request(`http://w${path}`));
          expect({ request: step.request, status: res.status, body: await res.json() }).toEqual({
            request: step.request,
            status: step.status,
            body: step.body,
          });
        }
      } finally {
        await p.runtime.close();
      }
      // Each route starts a loaded Worker: in a thread, an isolate of its own, built cold.
    },
    30_000,
  );
});
