import { expect, test } from "@playwright/test";
import { bundleProjectForBrowser } from "../conformance/browser-bundle.ts";
import { idFromName, namespaceKey } from "../src/core/id.ts";
import { shardOf } from "../src/core/shard.ts";

// A project's browser shards keep one storage format: the one their pools hold together
// (statewalker/cellb.dev#274). A shard whose own pool is empty must not take workerd's while
// another shard's pool holds celld's (CellB 0.29's default), or the requests it takes would
// compute other ids for the same names.
test("browser shards keep the storage format their pools hold together", async ({ page }) => {
  test.setTimeout(120_000);
  const project = await bundleProjectForBrowser("counter");
  const script = project.config.name ?? "counter";
  const idIn = (format: "celld" | "workerd", name: string) =>
    idFromName(namespaceKey(script, "Counter", format), name).toString();
  // A name whose object is shard 0's in celld's format and shard 1's in workerd's.
  const name = Array.from({ length: 256 }, (_, i) => `n${i}`).find(
    (n) => shardOf(idIn("celld", n), 2) === 0 && shardOf(idIn("workerd", n), 2) === 1,
  ) as string;
  const warnings: string[] = [];
  page.on("console", (m) => {
    if (/deprecated/.test(m.text())) warnings.push(m.text());
  });
  await page.goto("/shards/");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const run = async (job: { name: string; format?: "celld" | "workerd"; requests: string[] }) => {
    const r = await page.evaluate(
      // biome-ignore lint/suspicious/noExplicitAny: the page's job runner
      (j) => (window as any).__runShardsKept(j),
      { project, shards: 2, ...job },
    );
    expect(r.ok, r.error).toBe(true);
    return r as { answers: (number | string)[]; pools: (string[] | undefined)[] };
  };
  const base = `shards-fmt-${Date.now().toString(36)}`;

  // celld's format, named: the object is in shard 0's pool under its flat name, which is read
  // while shard 0's worker holds the pool.
  const celld = await run({ name: base, format: "celld", requests: [name, name] });
  expect(celld.answers).toEqual([1, 2]);
  expect(celld.pools[0]).toContain(`/Counter_${idIn("celld", name)}.sqlite`);
  expect(warnings).toEqual([]);
  // Shard 1's pool gone: as a shard that never held an object.
  // biome-ignore lint/suspicious/noExplicitAny: the page's helper
  await page.evaluate((pool) => (window as any).__dropPool(pool), `${base}-1`);

  // Named no more: celld's in both shards, whichever a request enters; one warning.
  const kept = await run({ name: base, requests: [name, name, name] });
  expect(kept.answers).toEqual([3, 4, 5]);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain(`OPFS pools "${base}-0", "${base}-1"`);
  expect(warnings[0]).toContain('format: "celld"');

  // New pools: workerd's, in both shards; no warning.
  const fresh = await run({ name: `${base}-new`, requests: [name, name, name] });
  expect(fresh.answers).toEqual([1, 2, 3]);
  expect(fresh.pools[1]).toContainEqual(
    expect.stringMatching(new RegExp(`/${idIn("workerd", name)}\\.sqlite$`)),
  );
  expect(warnings).toHaveLength(1);
});
