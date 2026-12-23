/// <reference lib="webworker" />
// Hosts CamelRun in this Dedicated Worker: cellb loads the folder `cellb build` wrote (`/app/`), its
// Durable Objects keep SQLite on OPFS, and the checks are the Node suite's (../test/scenario.ts).
import { loadProject } from "@statewalker/cellb/browser";
import { type Answers, Camel, notRun, scenario } from "../test/scenario.ts";

const scope = self as unknown as DedicatedWorkerGlobalScope;

/** Runs the checks on new storage named `data`, then loads CamelRun again on that storage. */
async function check(
  data: string,
): Promise<{ notRun: string[]; answers: Answers; history: string }> {
  const app = new URL("/app/", scope.location.origin).href;
  const { vars } = await (await fetch(`${app}wrangler.json`)).json();
  let project = await loadProject(app, { data });
  try {
    const missing = notRun(project.unsupported);
    const camel = await Camel.signUp(project, vars.ADMIN_SECRET, data);
    const answers = await scenario(camel);
    await project.close();
    project = await loadProject(app, { data });
    const history = await new Camel(project, camel.apiKey).history("chat");
    return { notRun: missing, answers, history };
  } finally {
    await project.close();
  }
}

scope.onmessage = async (e) => {
  const port = e.ports[0] as MessagePort;
  try {
    port.postMessage({ ok: true, value: await check(e.data.data) });
  } catch (err) {
    port.postMessage({ ok: false, error: String((err as Error)?.stack ?? err) });
  }
};
