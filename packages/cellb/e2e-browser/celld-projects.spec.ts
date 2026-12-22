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

// The same scenarios as test/p09 (celld's examples, ours and workerd's own tests), run on cellb
// INSIDE a browser — Dedicated Worker, SQLite on OPFS, browser fetch/WebSocket/Request — and
// compared with the transcripts and logs their judge recorded: the real `workerd serve`, workerd
// through Miniflare, or celld 0.6.3 where workerd cannot run the project (`celldOnly`). Each runs
// in the storage format scenarios.ts's `storageFormatOf` names (pages/projects/run-project.ts).
const golden = (name: string) =>
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, `../conformance/${goldenDir(name)}/${name}.json`),
      "utf8",
    ),
  );

/**
 * Runs a scenario in the page and compares it, its logs too, with its recording; with `noIsolate`
 * the Workers it loads run in the project's realm instead of isolates.
 */
async function check(
  page: Page,
  name: string,
  format?: "celld" | "workerd",
  noIsolate?: boolean,
  csp?: string,
) {
  const s = scenarios[name];
  const ref = s.wsServer ? await startReferenceServer() : undefined;
  try {
    // The project's Dedicated Worker under a Content Security Policy of its own: its script's.
    if (csp)
      await page.route("**/project-worker.ts*", async (route) => {
        const res = await route.fetch();
        await route.fulfill({
          response: res,
          headers: { ...res.headers(), "content-security-policy": csp },
        });
      });
    const project = await bundleProjectForBrowser(name);
    await page.goto("/projects/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const r = await page.evaluate((job) => (window as any).__runProject(job), {
      project,
      scenario: name,
      wsServer: ref ? `ws://127.0.0.1:${ref.port}` : undefined,
      format,
      noIsolate,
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
    test.fail(!!(s.browserGap ?? s.bundleGap), `browser gap: ${s.browserGap ?? s.bundleGap}`);
    test.setTimeout(wait + 60_000);
    await check(page, name);
  });
  // A KV or queue scenario workerd serve judges, once more in celld's storage format: KV and
  // Queues run workerd serve's own services in that format too and must answer as workerd serve
  // does (statewalker/cellb.dev#274; P09 does the same on Node).
  if (s.judge === "workerd-serve" && !s.knownGap && !s.workerdFormatOnly && usesKvOrQueues(name))
    test(`${name} — KV and queues in celld's storage format`, async ({ page }) => {
      test.fail(!!(s.browserGap ?? s.bundleGap), `browser gap: ${s.browserGap ?? s.bundleGap}`);
      test.setTimeout(wait + 60_000);
      await check(page, name, "celld");
    });
}

// A loaded Worker in its loader's realm (a browser host without `isolateScript`) still has its
// own `Cloudflare`, its modules' own `import.meta` and workerd's `require()`
// (statewalker/cellb.dev#559, #562).
for (const name of ["wd-loader-require", "wd-loader-meta"])
  test(`${name} — loaded into the project's realm`, async ({ page }) => {
    test.setTimeout(60_000);
    await check(page, name, undefined, true);
  });

// cellb.dev's example pages run a project in a Dedicated Worker whose Content Security Policy
// (the site kit's) allows no 'unsafe-eval', loading its Workers into that realm: a loaded
// CommonJS module then runs in strict mode (docs/gaps.md), which is `cspGap`.
const SITE_CSP = "script-src 'self' 'wasm-unsafe-eval' blob:";
for (const name of ["wd-loader-require", "wd-loader-meta"])
  test(`${name} — loaded into the project's realm, without 'unsafe-eval'`, async ({ page }) => {
    const s = scenarios[name];
    test.fail(!!s.cspGap, `CSP gap: ${s.cspGap}`);
    test.setTimeout(60_000);
    await check(page, name, undefined, true, SITE_CSP);
  });
