// The Workers globals are properties of the global object, as on workerd (statewalker/cellb.dev#458):
// `globalThis.WebSocketPair === WebSocketPair`, and `self.…` the same, in a project loaded from its
// sources and in a `cellb build` folder, both on Node.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProject, loadProject } from "@statewalker/cellb/node";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { NodeFilesApi } from "@statewalker/webrun-files-node";
import { describe, expect, test } from "vitest";

const encoder = new TextEncoder();
const NAMES = [
  "Request",
  "Response",
  "WebSocketPair",
  "caches",
  "HTMLRewriter",
  "WebSocketRequestResponsePair",
  "WebSocket",
];
// Each name read through the global object and through `self`, against the bare global.
const WORKER = `export default {
  fetch() {
    const seen = {
      ${NAMES.map((n) => `${n}: [globalThis.${n} === ${n}, self.${n} === ${n}, typeof ${n}]`).join(",\n      ")}
    };
    const pair = new globalThis.WebSocketPair();
    return Response.json({ seen, pair: Object.keys(pair).length });
  },
};
`;
const CONFIG = { name: "globals", main: "index.js", compatibility_date: "2026-01-01" };

async function sources() {
  const files = new MemFilesApi();
  await files.write("/index.js", [encoder.encode(WORKER)]);
  await files.write("/wrangler.json", [encoder.encode(JSON.stringify(CONFIG))]);
  return files;
}

async function expectOnGlobal(project: Awaited<ReturnType<typeof loadProject>>) {
  try {
    const answer = (await (await project.fetch(new Request("http://localhost/"))).json()) as {
      seen: Record<string, [boolean, boolean, string]>;
      pair: number;
    };
    for (const name of NAMES)
      expect([name, ...answer.seen[name]]).toEqual([name, true, true, answer.seen[name][2]]);
    expect(answer.seen.WebSocketPair[2]).toBe("function");
    expect(answer.pair).toBe(2);
  } finally {
    await project.close();
  }
}

describe("the Workers globals on the global object", () => {
  test("a project loaded from its sources", async () => {
    await expectOnGlobal(await loadProject(await sources()));
  });

  test("a cellb build folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cellb-globals-"));
    try {
      const src = join(dir, "src");
      const out = join(dir, "out");
      const files = new NodeFilesApi({ rootDir: dir });
      await files.write("/src/index.js", [encoder.encode(WORKER)]);
      await files.write("/src/wrangler.json", [encoder.encode(JSON.stringify(CONFIG))]);
      await buildProject(src, out);
      await expectOnGlobal(await loadProject(out));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
