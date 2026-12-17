// The `files` capability's engine side (src/volumes.ts): a rooted FilesApi keeps the guest inside
// its root, and an engine that cannot mount FilesApis refuses a spec with volumes instead of
// starting a container without them.
import { readText, writeText } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import type { ContainerEngine } from "../src/engine.ts";
import { HostMounts } from "../src/files/bridge.ts";
import { connectEngine } from "../src/rpc.ts";
import { rootedFilesApi, volumeContainerEngine } from "../src/volumes.ts";

describe("rootedFilesApi", () => {
  it("shows the root's folder as /, with paths relative to it", async () => {
    const fs = new MemFilesApi();
    await writeText(fs, "/pkg/a/b.txt", "inside");
    await writeText(fs, "/secret.txt", "outside");
    const view = rootedFilesApi(fs, "/pkg/");
    expect(await readText(view, "/a/b.txt")).toBe("inside");
    const listed: string[] = [];
    for await (const info of view.list("/", { recursive: true })) listed.push(info.path);
    expect(listed).toEqual(["/a", "/a/b.txt"]);
    await writeText(view, "/c.txt", "new");
    expect(await readText(fs, "/pkg/c.txt")).toBe("new");
    expect(await view.exists("/secret.txt")).toBe(false);
  });

  it("refuses a path that climbs above the root (EACCES)", async () => {
    const fs = new MemFilesApi();
    await writeText(fs, "/secret.txt", "outside");
    const view = rootedFilesApi(fs, "/pkg");
    await expect(view.stats("/../secret.txt")).rejects.toMatchObject({ code: "EACCES" });
    await expect(readText(view, "../secret.txt")).rejects.toMatchObject({ code: "EACCES" });
    await expect(writeText(view, "/../x.txt", "X")).rejects.toMatchObject({ code: "EACCES" });
    expect(await fs.exists("/x.txt")).toBe(false);
  });

  it("is the FilesApi itself for the root /", () => {
    const fs = new MemFilesApi();
    expect(rootedFilesApi(fs, "/")).toBe(fs);
  });
});

describe("volumes on engines", () => {
  const spec = { packages: [], volumes: [{ path: "/data", files: new MemFilesApi() }] };

  it("an engine in another thread refuses volumes: a FilesApi does not cross a port", async () => {
    const { port1, port2 } = new MessageChannel();
    const posted: unknown[] = [];
    port2.onmessage = (e) => void posted.push(e.data);
    const engine = connectEngine(port1);
    await expect(engine.start(spec)).rejects.toThrow(/volumeContainerEngine/);
    await new Promise((r) => setTimeout(r, 20));
    expect(posted).toEqual([]);
    port1.close();
    port2.close();
  });

  it("volumeContainerEngine registers each volume, passes mounts on, and frees them on a failed start", async () => {
    const mounts = new HostMounts();
    const seen: unknown[] = [];
    const failing: ContainerEngine = {
      running: 0,
      async start(s) {
        seen.push(s);
        throw new Error("no start");
      },
      async close() {},
    };
    const engine = volumeContainerEngine(failing, { mounts });
    expect(engine.volumes).toBe(true);
    expect(engine.checkIntercept).toBeUndefined(); // it intercepts only if the engine does
    await expect(engine.start({ ...spec, mounts: [{ path: "/x", id: 99 }] })).rejects.toThrow(
      "no start",
    );
    expect(seen).toEqual([
      {
        packages: [],
        mounts: [
          { path: "/x", id: 99 },
          { path: "/data", id: expect.any(Number) },
        ],
      },
    ]);
    expect(mounts.size).toBe(0);
  });
});
