import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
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
  type Target,
} from "../conformance/scenarios.js";
import { memoryObjectStore, type ObjectStore } from "../src/index.js";
import { nodeScenarioTarget, restarts } from "./node-scenario-target.js";
import { startReferenceServer } from "./ws-reference-server.js";

// celld's own examples, unchanged, from their own wrangler.jsonc, must answer exactly as
// the real celld 0.6.3 answered (conformance/golden, recorded by conformance/record-celld.ts).
// A scenario judged by workerd (`judge: "workerd"`) is compared with conformance/golden-workerd.
const golden = (name: string) =>
  JSON.parse(
    readFileSync(join(__dirname, `../conformance/${goldenDir(name)}/${name}.json`), "utf8"),
  );

async function target(
  name: string,
  bucketStore?: ObjectStore,
): Promise<Target & { unsupported: string[] }> {
  return nodeScenarioTarget(projectDir(name), "http://127.0.0.1:18701", {
    storage: { objects: bucketStore },
    // Judged by celld's recordings: celld's ids and tables, whatever the run's default format.
    // A scenario judged by workerd serve's recordings runs workerd's ids and tables, as P73 does
    // (statewalker/cellb.dev#269).
    format: scenarios[name].judge === "workerd-serve" ? "workerd" : "celld",
    restartable: restarts(scenarios[name]),
  });
}

// The scenarios run 4 at a time, so cron's 65 s overlaps the rest. Each has its own runtime
// (in-memory SQLite and files); what user code logs goes to the scenario whose async context
// logged it (cell_console lines, as celld prints them).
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

describe.concurrent("P09 celld examples on cellb (Node) vs recorded celld 0.6.3", () => {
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
  for (const name of Object.keys(scenarios)) {
    const scenario = scenarios[name];
    const wait =
      (scenario.settleMs ?? 1500) +
      scenario.steps.reduce((n, s) => n + ("waitMs" in s ? s.waitMs : 0), 0);
    (scenario.knownGap ? it.fails : it)(
      scenario.knownGap ? `${name} — known gap: ${scenario.knownGap}` : name,
      async () => {
        const expected = golden(name);
        const ref = scenario.wsServer ? await startReferenceServer() : undefined;
        const logs: string[] = [];
        try {
          const transcript = await scenarioLogs.run(logs, async () => {
            const t = await target(name);
            t.wsServer = ref ? `ws://127.0.0.1:${ref.port}` : undefined;
            return Promise.race([
              runScenario(t, scenario),
              new Promise<never>((_, rej) =>
                setTimeout(() => rej(new Error("scenario timed out")), wait + 15_000),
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
      },
      wait + 30_000,
    );
  }
});
