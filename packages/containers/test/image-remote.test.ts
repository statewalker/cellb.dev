// An image whose FilesApi is served from another process (statewalker/statewalker-root#817):
// a child Node process holds the images and serves them on a TCP socket. Here, in the guest's
// process, the socket is a MessagePort (the Node adapter, vcs-utils-node's connectSocketPort, then
// messagePortOverBytes), remoteImages() reads the image through it, and the shared-memory bridge
// stays on this side: HostMounts serves the engine's worker from this thread.
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createContainer } from "@statewalker/cellb/container";
import { connectSocketPort } from "@statewalker/vcs-utils-node/files";
import { readText } from "@statewalker/webrun-files";
import { duplexOverPort } from "@statewalker/webrun-rpc";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HostMounts } from "../src/files/bridge.ts";
import {
  type ImageSource,
  imageContainerEngine,
  messagePortOverBytes,
  remoteImages,
} from "../src/images/index.ts";
import { runtimes, workerEngine } from "./fixtures/image-runtimes.ts";

let child: ChildProcess;
let server: { port: number; pid: number; images: Record<string, string> };
const ports: MessagePort[] = [];

/** A new connection to the child process, as an ImageSource. */
async function connect(): Promise<ImageSource> {
  const socketPort = await connectSocketPort({ port: server.port });
  const call = duplexOverPort(socketPort);
  socketPort.start();
  const port = messagePortOverBytes(call);
  ports.push(port);
  return remoteImages(port);
}

beforeAll(async () => {
  child = spawn(
    process.execPath,
    [new URL("./fixtures/image-server-process.ts", import.meta.url).pathname],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const lines = createInterface({ input: child.stdout! });
  server = await new Promise((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`the image server exited (${code})`)));
    lines.once("line", (line) => resolve(JSON.parse(line)));
  });
});
afterAll(async () => {
  for (const p of ports) p.close();
  child?.kill();
});

describe("images served from another process", () => {
  it("runs in another process", () => {
    expect(server.pid).not.toBe(process.pid);
  });

  it("reads the composed image over the socket: whiteouts applied, writes refused", async () => {
    const images = await connect();
    const image = await images(server.images.node);
    expect(image.config).toMatchObject({
      entrypoint: ["node", "/app/serve"],
      cmd: ["--greeting", "hi"],
    });
    expect(await readText(image.files, "/hello.txt")).toBe("hello from the top layer\n");
    expect(await readText(image.files, "/lib/util.txt")).toBe("from the base layer\n");
    expect(await image.files.exists("/removed.txt")).toBe(false);
    expect(await image.files.stats("/nothing")).toBeUndefined();
    const names: string[] = [];
    for await (const e of image.files.list("/")) names.push(e.name);
    expect(names.sort()).toEqual(["hello.txt", "lib", "serve"]);
    await expect(image.files.write("/x.txt", [new Uint8Array([1])])).rejects.toThrow(/read-only/);
    await image.close?.();
  });

  it("refuses an unknown image", async () => {
    const images = await connect();
    await expect(images("f".repeat(40))).rejects.toThrow(/no image/);
  });

  for (const rt of runtimes) {
    it(`mounts and runs it on ${rt.name}, the bridge in this process`, async () => {
      const mounts = new HostMounts();
      const worker = workerEngine(rt.fixture, mounts);
      try {
        const engine = imageContainerEngine(worker.engine, { mounts, images: await connect() });
        const c = createContainer(engine, { packages: [], image: server.images[rt.image] });
        await c.start();
        try {
          const r = await c.exec(rt.probe);
          expect(r.exitCode, r.stderr).toBe(0);
          expect(JSON.parse(r.stdout)).toEqual({
            hello: "hello from the top layer\n",
            list: ["hello.txt", "lib", "serve"],
            lib: "from the base layer\n",
            write: rt.readOnlyErrno,
            mkdir: rt.readOnlyErrno,
          });
          await c.waitForPort(8080, 60_000);
          const res = await c.getTcpPort(8080).fetch("http://container/argv");
          const body = (await res.json()) as { argv: string[] };
          expect(body.argv.slice(-3)).toEqual(["/app/serve", "--greeting", "hi"]);
        } finally {
          await c.destroy();
        }
      } finally {
        await worker.close();
      }
    });
  }
});
