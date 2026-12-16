// An image's config fills the ContainerSpec (ADR app-images-as-git-layers, section 3): `cmd` is
// appended to `entrypoint` as Docker runs it, and the image is mounted read-only at `mountPath`.
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import type { ContainerEngine, ContainerHandle, ContainerSpec } from "../src/engine.ts";
import { HostMounts } from "../src/files/bridge.ts";
import {
  DEFAULT_MOUNT_PATH,
  imageCommand,
  imageContainerEngine,
  imageContainerSpec,
} from "../src/images/index.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

describe("imageCommand: Docker's ENTRYPOINT + CMD", () => {
  it("appends cmd to entrypoint", () => {
    expect(imageCommand({ entrypoint: ["node"], cmd: ["server.js", "--port", "8080"] })).toEqual([
      "node",
      "server.js",
      "--port",
      "8080",
    ]);
  });
  it("runs cmd alone without an entrypoint, and the entrypoint alone without cmd", () => {
    expect(imageCommand({ cmd: ["python", "app.py"] })).toEqual(["python", "app.py"]);
    expect(imageCommand({ entrypoint: ["python", "app.py"], cmd: [] })).toEqual([
      "python",
      "app.py",
    ]);
  });
  it("is undefined when the image names no command", () => {
    expect(imageCommand({})).toBeUndefined();
    expect(imageCommand({ entrypoint: [], cmd: [] })).toBeUndefined();
  });
});

describe("imageContainerSpec", () => {
  it("mounts the image read-only at /app by default and fills the spec from config", () => {
    const spec = imageContainerSpec(
      {
        entrypoint: ["python"],
        cmd: ["/app/main.py"],
        env: { MODE: "image", KEEP: "1" },
        workdir: "/app",
        packages: ["python/python"],
      },
      7,
    );
    expect(DEFAULT_MOUNT_PATH).toBe("/app");
    expect(spec).toEqual({
      packages: ["python/python"],
      entrypoint: ["python", "/app/main.py"],
      env: { MODE: "image", KEEP: "1" },
      workdir: "/app",
      mounts: [{ path: "/app", id: 7, readOnly: true }],
    });
  });

  it("mounts at the manifest's mountPath; the class's own fields win over the image's", () => {
    const spec = imageContainerSpec(
      {
        entrypoint: ["node"],
        cmd: ["a.js"],
        env: { MODE: "image", KEEP: "1" },
        workdir: "/srv",
        packages: ["wasmer/edgejs"],
        mountPath: "/srv",
      },
      3,
      {
        packages: ["wasmer/edgejs", "wasmer/bash"],
        env: { MODE: "class" },
        files: { "x.txt": "x" },
        mounts: [{ path: "/data", id: 9 }],
        label: "c1",
      },
    );
    expect(spec.packages).toEqual(["wasmer/edgejs", "wasmer/bash"]);
    expect(spec.env).toEqual({ MODE: "class", KEEP: "1" });
    expect(spec.entrypoint).toEqual(["node", "a.js"]);
    expect(spec.workdir).toBe("/srv");
    expect(spec.files).toEqual({ "x.txt": "x" });
    expect(spec.label).toBe("c1");
    expect(spec.mounts).toEqual([
      { path: "/srv", id: 3, readOnly: true },
      { path: "/data", id: 9 },
    ]);
    // an explicit entrypoint replaces the image's command (docker run --entrypoint)
    expect(
      imageContainerSpec({ entrypoint: ["node"], cmd: ["a.js"] }, 1, { entrypoint: ["sh"] }),
    ).toMatchObject({ entrypoint: ["sh"] });
  });
});

/** An engine that records what it was asked to start. */
function recordingEngine() {
  const started: ContainerSpec[] = [];
  let exit!: (r: { exitCode: number; reason: string }) => void;
  const engine: ContainerEngine = {
    running: 0,
    async start(spec) {
      started.push(spec);
      const done = new Promise<{ exitCode: number; reason: string }>((r) => {
        exit = r;
      });
      let running = true;
      const handle: ContainerHandle = {
        get running() {
          return running;
        },
        monitor: () => done,
        waitForPort: async () => {},
        fetch: async () => new Response(""),
        connect: () => {
          throw new Error("no");
        },
        exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        signal: async () => {},
        async destroy() {
          running = false;
          exit({ exitCode: 137, reason: "killed" });
          await done;
        },
      };
      return handle;
    },
    close: async () => {},
  };
  return { engine, started, exit: (code = 0) => exit({ exitCode: code, reason: "exit" }) };
}

describe("imageContainerEngine", () => {
  it("opens the image by commit id, mounts its files read-only and starts its command", async () => {
    const files = new MemFilesApi();
    const mounts = new HostMounts();
    const { engine, started } = recordingEngine();
    const opened: string[] = [];
    const closed: string[] = [];
    const images = imageContainerEngine(engine, {
      mounts,
      images: async (commit) => {
        opened.push(commit);
        return {
          files,
          config: { entrypoint: ["node"], cmd: ["/app/s.js"] },
          close: () => void closed.push(commit),
        };
      },
    });
    const handle = await images.start({ packages: [], image: COMMIT });
    expect(opened).toEqual([COMMIT]);
    expect(started[0].image).toBeUndefined();
    expect(started[0].entrypoint).toEqual(["node", "/app/s.js"]);
    expect(started[0].mounts).toEqual([{ path: "/app", id: expect.any(Number), readOnly: true }]);
    expect(mounts.size).toBe(1);
    await handle.destroy();
    // the mount and the image go with the container
    await new Promise((r) => setTimeout(r, 0));
    expect(mounts.size).toBe(0);
    expect(closed).toEqual([COMMIT]);
  });

  it("passes a spec without an image through unchanged", async () => {
    const { engine, started } = recordingEngine();
    const images = imageContainerEngine(engine, {
      mounts: new HostMounts(),
      images: async () => {
        throw new Error("not called");
      },
    });
    await images.start({ packages: ["python/python"], entrypoint: ["python"] });
    expect(started).toEqual([{ packages: ["python/python"], entrypoint: ["python"] }]);
  });

  it("mounts an image by commit id only: a ref name or a short id is refused", async () => {
    const { engine, started } = recordingEngine();
    const images = imageContainerEngine(engine, {
      mounts: new HostMounts(),
      images: async () => ({ files: new MemFilesApi(), config: {} }),
    });
    for (const image of ["refs/images/app/1.0", "app:1.0", COMMIT.slice(0, 12), `${COMMIT}\n`])
      await expect(images.start({ packages: [], image })).rejects.toThrow(/commit id/);
    expect(started).toEqual([]);
  });

  it("releases the mount when the container fails to start", async () => {
    const mounts = new HostMounts();
    let closed = 0;
    const images = imageContainerEngine(
      {
        running: 0,
        start: async () => {
          throw new Error("boom");
        },
        close: async () => {},
      },
      {
        mounts,
        images: async () => ({ files: new MemFilesApi(), config: {}, close: () => void closed++ }),
      },
    );
    await expect(images.start({ packages: [], image: COMMIT })).rejects.toThrow("boom");
    expect(mounts.size).toBe(0);
    expect(closed).toBe(1);
  });
});
