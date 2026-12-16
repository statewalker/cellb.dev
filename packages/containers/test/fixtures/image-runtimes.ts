// The engines the image tests run on, each in a worker of its own with its guests' files served
// from the test's thread (the shared-memory bridge), and a probe per engine.
import { Worker } from "node:worker_threads";
import { type HostMounts, serveHostFiles } from "../../src/files/bridge.ts";
import { connectEngine } from "../../src/rpc.ts";
import type { TestImage } from "./test-images.ts";

/** An engine in a worker of its own, its guests' files served by `mounts` on this thread. */
export function workerEngine(fixture: string, mounts: HostMounts) {
  const worker = new Worker(new URL(fixture, new URL("../", import.meta.url)));
  const engineChannel = new MessageChannel();
  const filesChannel = new MessageChannel();
  serveHostFiles(filesChannel.port1, mounts);
  worker.postMessage({ engine: engineChannel.port2, files: filesChannel.port2 }, [
    engineChannel.port2,
    filesChannel.port2,
  ] as never);
  const engine = connectEngine(engineChannel.port1);
  return {
    engine,
    async close() {
      await engine.close().catch(() => {});
      engineChannel.port1.close();
      filesChannel.port1.close();
      await worker.terminate();
    },
  };
}

export interface Runtime {
  name: string;
  fixture: string;
  image: TestImage;
  /** Prints JSON: what the guest read from the image, and the error code of a write into it */
  probe: string[];
  /**
   * The errno a guest sees for a write into the image. The bridge answers EROFS on both engines
   * (test/files-volume.test.ts); Wasmer's core (compiled into @wasmer/sdk, beyond its JS patch)
   * has no read-only error of its own and gives the guest EPERM for every refusal.
   */
  readOnlyErrno: string;
}

const py = (code: string) => ["python", "-c", code];
const js = (code: string) => ["node", "-e", code];

export const runtimes: Runtime[] = [
  {
    name: "wasmer",
    fixture: "./fixtures/isolated-wasmer-worker.ts",
    image: "python",
    readOnlyErrno: "EPERM",
    probe: py(`
import errno, json, os
r = {"hello": open("/app/hello.txt").read(), "list": sorted(os.listdir("/app")), "lib": open("/app/lib/util.txt").read()}
try:
    open("/app/hello.txt", "w").write("X")
    r["write"] = "ok"
except OSError as e:
    r["write"] = errno.errorcode.get(e.errno, str(e.errno))
try:
    os.mkdir("/app/new")
    r["mkdir"] = "ok"
except OSError as e:
    r["mkdir"] = errno.errorcode.get(e.errno, str(e.errno))
print(json.dumps(r))
`),
  },
  {
    name: "lifo",
    fixture: "./fixtures/isolated-lifo-worker.ts",
    image: "node",
    readOnlyErrno: "EROFS",
    probe: js(`
const fs = require("fs");
const r = { hello: fs.readFileSync("/app/hello.txt", "utf8"), list: fs.readdirSync("/app").sort(), lib: fs.readFileSync("/app/lib/util.txt", "utf8") };
try { fs.writeFileSync("/app/hello.txt", "X"); r.write = "ok"; } catch (e) { r.write = e.code; }
try { fs.mkdirSync("/app/new"); r.mkdir = "ok"; } catch (e) { r.mkdir = e.code; }
console.log(JSON.stringify(r));
`),
  },
];
