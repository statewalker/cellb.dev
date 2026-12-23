// CamelRun in Chromium: `pnpm run build` wrote it to browser/public/app, and a Dedicated Worker
// loads it with cellb's browser loadProject (SQLite WASM on OPFS) and makes the Node suite's checks.
import { expect, test } from "@playwright/test";

test("CamelRun on cellb in Chromium", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/");
  await expect(page.locator("body[data-ready=true]")).toBeAttached();
  const { unsupported, answers, history } = await page.evaluate(
    (data) => (window as any).__camel({ data }),
    `camelrun-${Date.now()}`,
  );
  expect(unsupported).toEqual([]);
  expect(answers.echo).toContain("hello cellb");
  expect(answers.events).toBe(true);
  expect(answers.code).toContain("42");
  expect(answers.file).toContain("kept in a repository");
  expect(answers.together).toEqual(
    ["a", "b", "c", "d"].map((name) => expect.stringContaining(`question-${name}`)),
  );
  expect(answers.callerTool).toContain("answered by the caller");
  expect(answers.scheduled).toBe(true);
  expect(answers.anthropic).toContain("hello from the SDK");
  expect(answers.signingKeys).toEqual([expect.any(String)]);
  // The agents are there again after CamelRun was closed and loaded once more.
  expect(history).toContain("hello cellb");
  expect(history).toContain("scheduled hello");
});
