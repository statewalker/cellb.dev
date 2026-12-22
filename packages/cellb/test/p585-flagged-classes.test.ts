// The classes workerd gives Worker code only by flag (statewalker/cellb.dev#585): MessageChannel
// and MessagePort under expose_global_message_channel (on from 2025-08-15), the Performance
// classes under enable_global_performance_classes or enable_nodejs_perf_hooks_module (implied by
// nodejs_compat from 2026-03-17), and EventCounts never, in a project loaded from its sources and
// in a `cellb build` folder on Node. The conformance scenarios `compat-global-classes*` check the
// same against workerd serve.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProject, loadProject } from "@statewalker/cellb/node";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { NodeFilesApi } from "@statewalker/webrun-files-node";
import { describe, expect, test } from "vitest";

const encoder = new TextEncoder();
const NAMES = [
  "MessageChannel",
  "MessagePort",
  "PerformanceMark",
  "PerformanceObserver",
  "EventCounts",
];
const WORKER = `export default {
  fetch() {
    return Response.json({
      ${NAMES.map((n) => `${n}: [typeof ${n}, typeof globalThis.${n}, typeof self.${n}]`).join(",\n      ")}
    });
  },
};
`;
const all = (type: string) => [type, type, type];

async function sources(config: object) {
  const files = new MemFilesApi();
  await files.write("/index.js", [encoder.encode(WORKER)]);
  await files.write("/wrangler.json", [encoder.encode(JSON.stringify(config))]);
  return files;
}

async function seen(project: Awaited<ReturnType<typeof loadProject>>) {
  try {
    return {
      answer: await (await project.fetch(new Request("http://localhost/"))).json(),
      warnings: project.warnings.filter((w) => /message_channel|performance_classes/.test(w)),
    };
  } finally {
    await project.close();
  }
}

const EARLY = { name: "early", main: "index.js", compatibility_date: "2025-08-14" };
const NONE = {
  MessageChannel: all("undefined"),
  MessagePort: all("undefined"),
  PerformanceMark: all("undefined"),
  PerformanceObserver: all("undefined"),
  EventCounts: all("undefined"),
};

describe("the classes a project's flags leave out", () => {
  test("a project loaded from its sources, before both flags", async () => {
    expect(await seen(await loadProject(await sources(EARLY)))).toEqual({
      answer: NONE,
      warnings: [],
    });
  });

  test("a project loaded from its sources, with them", async () => {
    const config = { ...EARLY, compatibility_date: "2026-12-17" };
    expect(await seen(await loadProject(await sources(config)))).toEqual({
      answer: {
        MessageChannel: all("function"),
        MessagePort: all("function"),
        PerformanceMark: all("function"),
        PerformanceObserver: all("function"),
        EventCounts: all("undefined"),
      },
      warnings: [],
    });
  });

  test("a cellb build folder, before both flags", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cellb-flagged-"));
    try {
      const files = new NodeFilesApi({ rootDir: dir });
      await files.write("/src/index.js", [encoder.encode(WORKER)]);
      await files.write("/src/wrangler.json", [encoder.encode(JSON.stringify(EARLY))]);
      await buildProject(join(dir, "src"), join(dir, "out"));
      expect(await seen(await loadProject(join(dir, "out")))).toEqual({
        answer: NONE,
        warnings: [],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
