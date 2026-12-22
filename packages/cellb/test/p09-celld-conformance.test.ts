import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { projectDir } from "../conformance/projects.js";
import {
  alignDocumentedDifferences,
  formatLog,
  goldenDir,
  normalizeLogs,
  runScenario,
  scenarios,
  storageFormatOf,
  type Target,
} from "../conformance/scenarios.js";
import { memoryObjectStore, type ObjectStore } from "../src/index.js";
import { nodeScenarioTarget, restarts } from "./node-scenario-target.js";
import { startReferenceServer } from "./ws-reference-server.js";

// Every scenario of the corpus (celld's examples, ours, workerd's own tests), each from its own
// wrangler.jsonc, must answer as the runtime that judges it answered: the real `workerd serve`
// (`judge: "workerd-serve"`, conformance/golden-workerd-serve), workerd through Miniflare for the
// projects `workerd serve` cannot run (`judge: "workerd"`, conformance/golden-workerd), else celld
// 0.6.3 (conformance/golden, recorded by conformance/record-celld.ts), only where workerd cannot
// run the project at all (`celldOnly`).
const golden = (name: string) =>
  JSON.parse(
    readFileSync(join(__dirname, `../conformance/${goldenDir(name)}/${name}.json`), "utf8"),
  );

async function target(
  name: string,
  bucketStore?: ObjectStore,
  format?: "celld" | "workerd",
): Promise<Target & { unsupported: string[] }> {
  return nodeScenarioTarget(projectDir(name), "http://127.0.0.1:18701", {
    storage: { objects: bucketStore },
    // Judged by celld's recordings: celld's ids and tables. Judged by workerd's: the run's
    // default format (workerd's; celld's under CELLB_STORAGE_FORMAT=celld, data kept in celld's
    // format answering as workerd does), unless only workerd's gives the answers (ids).
    format: format ?? storageFormatOf(name),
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

// The scenarios run 4 at a time, so cron's 65 s overlaps the rest. Each has its own runtime
// (in-memory SQLite and files); what user code logs goes to the scenario whose async context
// logged it, formatted as workerd prints it (formatLog).
vi.setConfig({ maxConcurrency: 4 });
const scenarioLogs = new AsyncLocalStorage<string[]>();
const methods = ["log", "info", "warn", "error", "debug"] as const;
const originals = methods.map((m) => console[m]);
beforeAll(() => {
  for (const [i, m] of methods.entries())
    console[m] = (...args: unknown[]) => {
      const logs = scenarioLogs.getStore();
      if (logs) logs.push(formatLog(args));
      else originals[i](...args);
    };
});
afterAll(() => {
  for (const [i, m] of methods.entries()) console[m] = originals[i];
});

describe.concurrent("P09 conformance scenarios on cellb (Node) vs their recordings", () => {
  // The R2 projects once more with objects in celld's bucket layout (r2-celld.ts): the same
  // answers whichever store R2 uses, but for the etags: celld's bucket gives its own (in dev
  // mode a store generation), where workerd's engine gives the MD5s the recordings hold.
  const celldEtags = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(celldEtags)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v).map(([k, x]) => [
              k,
              k === "etag" || k === "httpEtag" ? "<etag>" : celldEtags(x),
            ]),
          )
        : v;
  for (const name of Object.keys(scenarios).filter((n) => n.startsWith("r2")))
    it(`${name} — R2 in celld's bucket layout`, async () => {
      const t = await target(name, memoryObjectStore());
      const transcript = await runScenario(t, scenarios[name]);
      const expected = golden(name);
      expect(celldEtags(alignDocumentedDifferences(transcript, expected.transcript))).toEqual(
        celldEtags(expected.transcript),
      );
    }, 30_000);
  const waitOf = (name: string) =>
    (scenarios[name].settleMs ?? 1500) +
    scenarios[name].steps.reduce((n, s) => n + ("waitMs" in s ? s.waitMs : 0), 0);
  /** Runs a scenario and compares it, its log too, with its recording. */
  const check = async (name: string, format?: "celld" | "workerd") => {
    const scenario = scenarios[name];
    const expected = golden(name);
    const ref = scenario.wsServer ? await startReferenceServer() : undefined;
    const logs: string[] = [];
    try {
      const transcript = await scenarioLogs.run(logs, async () => {
        const t = await target(name, undefined, format);
        t.wsServer = ref ? `ws://127.0.0.1:${ref.port}` : undefined;
        return Promise.race([
          runScenario(t, scenario),
          new Promise<never>((_, rej) =>
            setTimeout(() => rej(new Error("scenario timed out")), waitOf(name) + 15_000),
          ),
        ]);
      });
      expect(alignDocumentedDifferences(transcript, expected.transcript)).toEqual(
        expected.transcript,
      );
      if (expected.logs) {
        await new Promise((r) => setTimeout(r, scenario.settleMs ?? 1500));
        expect(normalizeLogs(logs, scenario)).toEqual(expected.logs);
      }
    } finally {
      await ref?.close();
    }
  };
  for (const name of Object.keys(scenarios)) {
    const scenario = scenarios[name];
    (scenario.knownGap ? it.fails : it)(
      scenario.knownGap ? `${name} — known gap: ${scenario.knownGap}` : name,
      () => check(name),
      waitOf(name) + 30_000,
    );
  }
  // The KV and queue scenarios workerd serve judges, once more in celld's storage format: KV and
  // Queues run workerd serve's own services in that format too, and must answer as workerd serve
  // does (statewalker/cellb.dev#274).
  for (const name of Object.keys(scenarios).filter(
    (n) =>
      scenarios[n].judge === "workerd-serve" &&
      !scenarios[n].knownGap &&
      !scenarios[n].workerdFormatOnly &&
      usesKvOrQueues(n),
  ))
    it(
      `${name} — KV and queues in celld's storage format`,
      () => check(name, "celld"),
      waitOf(name) + 30_000,
    );
});
