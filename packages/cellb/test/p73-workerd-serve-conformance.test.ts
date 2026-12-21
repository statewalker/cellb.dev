import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { projectDir } from "../conformance/projects.js";
import {
  alignDocumentedDifferences,
  type Exchange,
  runScenario,
  scenarios,
  type Target,
} from "../conformance/scenarios.js";
import { differs } from "../conformance/workerd-serve-differs.js";
import { nodeScenarioTarget, restarts } from "./node-scenario-target.js";
import { startReferenceServer } from "./ws-reference-server.js";

// CellB in workerd's storage format (workerd's ids and tables) must answer as the real workerd
// answered: conformance/golden-workerd-serve, recorded by conformance/record-workerd-serve.ts
// with `workerd serve` on each project's own wrangler.jsonc (statewalker/cellb.dev#269).
// What still differs is pinned in `differs` (conformance/workerd-serve-differs.ts) with its reason; a pinned scenario that starts
// to agree turns red, so the list only shrinks.
const dir = join(__dirname, "../conformance/golden-workerd-serve");
const golden = (name: string) =>
  JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")) as { transcript: Exchange[] };

export { differs };

async function target(name: string, format: "celld" | "workerd" = "workerd"): Promise<Target> {
  return nodeScenarioTarget(projectDir(name), "http://127.0.0.1:18702", {
    format,
    restartable: restarts(scenarios[name]),
  });
}

/** Whether a scenario's project declares KV namespaces or queues. */
function usesKvOrQueues(name: string): boolean {
  const config = ["wrangler.jsonc", "wrangler.json"]
    .map((f) => join(projectDir(name), f))
    .find((f) => existsSync(f));
  return !!config && /"(kv_namespaces|queues)"\s*:/.test(readFileSync(config, "utf8"));
}

vi.setConfig({ maxConcurrency: 4 });
describe.concurrent("P73 cellb in workerd's format vs recorded workerd serve", () => {
  for (const name of Object.keys(scenarios).filter((n) => existsSync(join(dir, `${n}.json`)))) {
    const scenario = scenarios[name];
    const wait =
      (scenario.settleMs ?? 1500) +
      scenario.steps.reduce((n, s) => n + ("waitMs" in s ? s.waitMs : 0), 0);
    const check = async (format?: "celld" | "workerd") => {
      const expected = golden(name);
      const ref = scenario.wsServer ? await startReferenceServer() : undefined;
      try {
        const t = await target(name, format);
        t.wsServer = ref ? `ws://127.0.0.1:${ref.port}` : undefined;
        const transcript = await Promise.race([
          runScenario(t, scenario),
          new Promise<never>((_, rej) =>
            setTimeout(() => rej(new Error("scenario timed out")), wait + 15_000),
          ),
        ]);
        expect(alignDocumentedDifferences(transcript, expected.transcript)).toEqual(
          expected.transcript,
        );
      } finally {
        await ref?.close();
      }
    };
    (differs[name] ? it.fails : it)(
      differs[name] ? `${name} — differs: ${differs[name]}` : name,
      () => check(),
      wait + 30_000,
    );
    // KV and Queues answer as workerd serve's in celld's storage format too, where they keep
    // celld's namespace and queue cells (bindings/celld-kv.ts, celld-queues.ts;
    // statewalker/cellb.dev#274).
    if (!differs[name] && usesKvOrQueues(name))
      it(`${name} — KV and queues in celld's storage format`, () => check("celld"), wait + 30_000);
  }
});
