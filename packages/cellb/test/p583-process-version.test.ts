// The Node.js version a project's `process` reports is workerd's for its flags, not the host's
// (statewalker/cellb.dev#583): `v24.22.2` with nodejs_process_version_24 (on from 2026-11-24),
// `v22.23.4` without, none before enable_nodejs_process_v2 (implied by nodejs_compat from
// 2025-09-15), in a project loaded from its sources and in a `cellb build` folder on Node, with
// the host's own `process` left as it is. The conformance scenarios `compat-process-version*`
// check the same against workerd serve.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProject, loadProject } from "@statewalker/cellb/node";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { NodeFilesApi } from "@statewalker/webrun-files-node";
import { describe, expect, test } from "vitest";

const encoder = new TextEncoder();
const WORKER = `import nodeProcess from "node:process";
export default {
  fetch() {
    process.env.SEEN_BY_THE_HOST = "yes";
    const answer = {
      version: nodeProcess.version ?? "none",
      node: nodeProcess.versions?.node ?? "none",
      inVersion: "version" in process,
      keys: Object.keys(process).includes("version"),
      same: process === nodeProcess && globalThis.process === nodeProcess,
    };
    // The bundle's global, never the host's.
    globalThis.process = { replaced: true };
    return Response.json(answer);
  },
};
`;

async function sources(date: string, flags: string[] = []) {
  const files = new MemFilesApi();
  await files.write("/index.js", [encoder.encode(WORKER)]);
  const config = {
    name: "v",
    main: "index.js",
    compatibility_date: date,
    compatibility_flags: flags,
  };
  await files.write("/wrangler.json", [encoder.encode(JSON.stringify(config))]);
  return files;
}

async function seen(project: Awaited<ReturnType<typeof loadProject>>): Promise<unknown> {
  try {
    return await (await project.fetch(new Request("http://localhost/"))).json();
  } finally {
    await project.close();
  }
}

const V24 = { version: "v24.22.2", node: "24.22.2", inVersion: true, keys: true, same: true };
const V22 = { version: "v22.23.4", node: "22.23.4", inVersion: true, keys: true, same: true };
const NONE = { version: "none", node: "none", inVersion: false, keys: false, same: true };

describe("the Node.js version of a project's process", () => {
  test("a project loaded from its sources, by its date and flags", async () => {
    const hostProcess = globalThis.process;
    const hostVersion = process.version;
    expect(await seen(await loadProject(await sources("2026-12-17")))).toEqual(V24);
    expect(await seen(await loadProject(await sources("2026-11-23")))).toEqual(V22);
    expect(
      await seen(await loadProject(await sources("2026-12-17", ["no_nodejs_process_version_24"]))),
    ).toEqual(V22);
    expect(await seen(await loadProject(await sources("2025-09-14", ["nodejs_compat"])))).toEqual(
      NONE,
    );
    // The host's own process is untouched, and its env still the one the Worker writes to.
    expect(globalThis.process).toBe(hostProcess);
    expect(process.version).toBe(hostVersion);
    expect(process.env.SEEN_BY_THE_HOST).toBe("yes");
    delete process.env.SEEN_BY_THE_HOST;
  }, 30_000);

  test("a cellb build folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cellb-process-version-"));
    try {
      const files = new NodeFilesApi({ rootDir: dir });
      await files.write("/src/index.js", [encoder.encode(WORKER)]);
      const config = { name: "v", main: "index.js", compatibility_date: "2026-11-23" };
      await files.write("/src/wrangler.json", [encoder.encode(JSON.stringify(config))]);
      await buildProject(join(dir, "src"), join(dir, "out"));
      expect(await seen(await loadProject(join(dir, "out")))).toEqual(V22);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
