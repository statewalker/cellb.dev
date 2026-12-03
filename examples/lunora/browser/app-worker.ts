/// <reference lib="webworker" />
// Hosts Lunora's todo-app in this Dedicated Worker: cellb loads the folder written by `cellb build`
// (`/app/`), and its ShardDO keeps SQLite on OPFS. The page (main.ts) sends commands as messages;
// the calls are the Node suite's (test/scenario.ts).

import { loadProject } from "@statewalker/cellb/browser";
import { liveUpdate, rpc } from "../test/scenario.js";

type Project = Awaited<ReturnType<typeof loadProject>>;
let project: Project | undefined;

const scope = self as unknown as DedicatedWorkerGlobalScope;
scope.onmessage = async (e) => {
  const port = e.ports[0] as MessagePort;
  const msg = e.data as
    | { type: "start"; data: string }
    | { type: "rpc"; path: string; args?: unknown }
    | { type: "live"; text: string }
    | { type: "stop" };
  try {
    if (msg.type === "start") {
      project = await loadProject(new URL("/app/", scope.location.origin).href, { data: msg.data });
      port.postMessage({ ok: true, value: project.unsupported });
      return;
    }
    if (msg.type === "stop") {
      await project?.close();
      project = undefined;
      port.postMessage({ ok: true });
      return;
    }
    if (!project) throw new Error("the app is not loaded");
    const value =
      msg.type === "rpc"
        ? await rpc(project, msg.path, msg.args)
        : await liveUpdate(project, msg.text);
    port.postMessage({ ok: true, value });
  } catch (err) {
    port.postMessage({ ok: false, error: String((err as Error)?.stack ?? err) });
  }
};
