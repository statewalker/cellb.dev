import { expect, test } from "@playwright/test";

// statewalker/cellb.dev#646: the facets of loaded code have an OPFS pool each. What the pool of
// their loaded id held before is copied to it, with the facets beneath, and left as it is.
for (const format of ["workerd", "celld"] as const)
  test(`facets take over what their loaded id's pool held, in ${format}'s layout`, async ({
    page,
  }) => {
    await page.goto("/facet-pools/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const r = await page.evaluate((a) => (window as any).__facetPools(a), {
      format,
      prefix: `pools-${format}-${Date.now().toString(36)}`,
    });
    expect(r.error).toBeUndefined();
    const old = ["a", "b"].flatMap((c) =>
      ["", "/facets/in%2Fner", "/facets/in%2Fner/facets/deep"].map(
        (f) => `old App/${c.repeat(64)}${f}`,
      ),
    );
    expect(r.copied).toEqual(old.map((v) => [v]));
    expect(r.kept).toEqual(old.map((v) => [v, "new"]));
    expect(r.left).toEqual(old.map((v) => [v]));
  });

test("a facet waits for the pool a worker that ended still holds, and keeps its data", async ({
  page,
}) => {
  await page.goto("/facet-pools/");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const r = await page.evaluate((a) => (window as any).__heldPool(a), {
    format: "workerd",
    prefix: `held-${Date.now().toString(36)}`,
  });
  expect(r).toEqual({ waited: true, read: [`old App/${"a".repeat(64)}`, "new"] });
});

// The former pool may hold a write its worker never finished, and the journal that undoes it.
for (const format of ["workerd", "celld"] as const)
  test(`a facet takes over a database whose last write was cut off, in ${format}'s layout`, async ({
    page,
  }) => {
    await page.goto("/facet-pools/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const r = await page.evaluate((a) => (window as any).__tornPool(a), {
      format,
      prefix: `torn-${format}-${Date.now().toString(36)}`,
    });
    expect(r).toEqual({ check: ["ok"], rows: [400, 1000] });
  });
