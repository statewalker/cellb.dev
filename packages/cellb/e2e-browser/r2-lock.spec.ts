import { expect, test } from "@playwright/test";

// statewalker/cellb.dev#519: workerd serve's R2 store locks across processes; CellB's port
// (r2-blobs.ts over store-lock.ts) takes a Web Lock in browsers, so two workers (or tabs) over
// one OPFS store exclude each other: each create-only write is won by one of them.
test("two workers over one OPFS R2 store: each create-only write is won once", async ({ page }) => {
  await page.goto("/labs/r2-lock.html");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const keys = Array.from({ length: 40 }, (_, i) => `k${i}`);
  const dir = `r2-lock-${Date.now().toString(36)}`;
  const results = await page.evaluate((job) => (window as any).__race(job), { dir, keys });
  for (const r of results) expect(r.ok, r.error).toBe(true);
  expect(results.reduce((n: number, r: { won: number }) => n + r.won, 0)).toBe(keys.length);
});
