import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { bundleProjectForBrowser } from "../conformance/browser-bundle.ts";
import { projectDir } from "../conformance/projects.ts";
import {
  alignBrowserDifferences,
  alignDocumentedDifferences,
  goldenDir,
  scenarios,
} from "../conformance/scenarios.ts";
import { startReferenceServer } from "../test/ws-reference-server.ts";

// The same 25 projects as test/p09 (celld's examples and ours), run on cellb INSIDE
// a browser — Dedicated Worker, SQLite on OPFS, browser fetch/WebSocket/Request — and compared
// with the transcripts and logs recorded from the real celld 0.6.2.
const golden = (name: string) =>
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, `../conformance/${goldenDir(name)}/${name}.json`),
      "utf8",
    ),
  );

/** Runs a scenario in the page and compares it, its logs too, with its recording. */
async function check(page: Page, name: string, format?: "celld" | "workerd") {
  const s = scenarios[name];
  const ref = s.wsServer ? await startReferenceServer() : undefined;
  try {
    const project = await bundleProjectForBrowser(name);
    await page.goto("/projects/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const r = await page.evaluate((job) => (window as any).__runProject(job), {
      project,
      scenario: name,
      wsServer: ref ? `ws://127.0.0.1:${ref.port}` : undefined,
      format,
    });
    expect(r.ok, r.error).toBe(true);
    const expected = golden(name);
    const aligned = alignDocumentedDifferences(r.transcript, expected.transcript);
    expect(alignBrowserDifferences(aligned, expected.transcript)).toEqual(expected.transcript);
    if (expected.logs) expect(r.logs).toEqual(expected.logs);
  } finally {
    await ref?.close();
  }
}

/** Whether a scenario's project declares KV namespaces or queues. */
function usesKvOrQueues(name: string): boolean {
  const config = ["wrangler.jsonc", "wrangler.json"]
    .map((f) => join(projectDir(name), f))
    .find((f) => existsSync(f));
  return !!config && /"(kv_namespaces|queues)"\s*:/.test(readFileSync(config, "utf8"));
}

for (const name of Object.keys(scenarios)) {
  const s = scenarios[name];
  const wait =
    (s.settleMs ?? 1500) + s.steps.reduce((n, st) => n + ("waitMs" in st ? st.waitMs : 0), 0);
  test(name, async ({ page }) => {
    test.skip(!!s.knownGap, `known gap: ${s.knownGap}`);
    test.fail(!!s.browserGap, `browser gap: ${s.browserGap}`);
    test.setTimeout(wait + 60_000);
    await check(page, name);
  });
  // A KV or queue scenario workerd serve judges, once more in celld's storage format: there KV
  // and Queues keep celld's namespace and queue cells behind workerd serve's services and must
  // answer as workerd serve does (statewalker/cellb.dev#274; P09 does the same on Node).
  if (s.judge === "workerd-serve" && !s.knownGap && usesKvOrQueues(name))
    test(`${name} — KV and queues in celld's storage format`, async ({ page }) => {
      test.fail(!!s.browserGap, `browser gap: ${s.browserGap}`);
      test.setTimeout(wait + 60_000);
      await check(page, name, "celld");
    });
}
