import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { fixedTimeAssets } from "../conformance/asset-times.js";
import type { Target } from "../conformance/scenarios.js";
import { withContentLength } from "../conformance/scenarios.js";
import { createWebSocketClass } from "../src/index.js";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";
import { readWranglerConfig } from "../src/project/node-project.js";

type LoadOptions = Omit<Parameters<typeof loadNodeProject>[1], "openSql" | "files">;

/**
 * A conformance scenario's target: the project on cellb in this process, with in-memory files.
 * With `restartable`, its cells are files in a directory of their own, so a `restart` step can
 * close the runtime and load the project again on them.
 */
export async function nodeScenarioTarget(
  dir: string,
  origin: string,
  options: LoadOptions & { restartable?: boolean },
): Promise<Target & { unsupported: string[] }> {
  const { restartable, ...load } = options;
  const cells = restartable ? mkdtempSync(join(tmpdir(), "cellb-scenario-")) : undefined;
  const files = new MemFilesApi();
  const { assets } = readWranglerConfig(dir);
  // Every asset with one mtime, as record-workerd-serve.ts gives workerd serve's copy.
  const assetFiles = assets?.directory ? fixedTimeAssets(dir, assets.directory) : undefined;
  // What the host prints about the project's config at each start (workerd serve's stderr).
  let hostLog: string[] = [];
  const start = () => {
    hostLog = [];
    return loadNodeProject(dir, {
      ...(assetFiles ? { assetFiles } : {}),
      log: (message: string) => hostLog.push(...message.split("\n")),
      ...load,
      openSql: nodeSqliteOpener(cells),
      files,
      ...(cells ? { dataDir: cells } : {}),
    });
  };
  let { runtime, unsupported } = await start();
  let WS = createWebSocketClass((url, p) => runtime.connectWebSocket(url, p));
  return {
    unsupported,
    origin,
    hostLog: () => hostLog,
    fetch: async (req) => withContentLength(req, await runtime.fetch(req)),
    websocket: (url) =>
      new Promise((resolve, reject) => {
        const ws = new WS(url);
        const queue: unknown[] = [];
        const waiters: ((v: unknown) => void)[] = [];
        ws.onmessage = (e: MessageEvent) =>
          waiters.length ? (waiters.shift() as (v: unknown) => void)(e.data) : queue.push(e.data);
        ws.onerror = () => reject(new Error("websocket error"));
        ws.onopen = () =>
          resolve({
            send: (m: string) => ws.send(m),
            next: () =>
              queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r)),
            close: () => ws.close(),
          });
      }),
    restart: cells
      ? async () => {
          await runtime.close();
          ({ runtime, unsupported } = await start());
          WS = createWebSocketClass((url, p) => runtime.connectWebSocket(url, p));
        }
      : undefined,
  };
}

/** Whether a scenario restarts its runtime (its target must be restartable). */
export const restarts = (s: { steps: object[] }) => s.steps.some((st) => "restart" in st);
