import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { idFromName, namespaceKey } from "../src/core/id.ts";
import { shardOf } from "../src/core/shard.ts";
import { bundleWorkerForBrowser } from "../src/node.ts";
import { parseJsonc } from "../src/project/jsonc.ts";
import { routerCode } from "./router-code.ts";

// statewalker/cellb.dev#246: the shards hold one fragment set for the origin. A fragment added in
// one tab only is served by the shards every tab runs, and a tab that opens takes over shards with
// the origin's fragments already in them.

const FIXTURES = join(import.meta.dirname, "../test/fixtures/fragments");
const SHARDS = 2;

async function alpha() {
  const dir = join(FIXTURES, "alpha");
  return {
    config: parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")) as object,
    code: await bundleWorkerForBrowser(join(dir, "worker.js")),
  };
}

/** Fragment ids whose fragment DO lives in shard 0 and in shard 1. */
function oneIdPerShard(stamp: string): string[] {
  const ns = namespaceKey("fragment", "Fragment");
  const ids: string[] = [];
  for (let i = 0; ids.length < SHARDS; i++) {
    const id = `alpha-${stamp}-${i}`;
    if (shardOf(idFromName(ns, id).toString(), SHARDS) === ids.length) ids.push(id);
  }
  return ids;
}

async function join2(page: Page) {
  await page.goto("/tabs/index.html");
  await page.waitForFunction(
    () => document.body.dataset.ready === "true" || document.body.dataset.error,
  );
  expect(await page.evaluate(() => document.body.dataset.error ?? null)).toBeNull();
  await page.evaluate((job) => (window as any).__joinFragments(job), {
    shards: SHARDS,
    router: await routerCode(),
  });
}

const owned = (page: Page) => page.evaluate(() => document.body.dataset.fragmentsOwned ?? "");
const add = (page: Page, id: string, f: { config: object; code: string }) =>
  page.evaluate((job) => (window as any).__addFragment(job), { id, ...f });

/** `n` requests to each fragment from `page`: every answer, as `status label n`. */
const hit = (page: Page, ids: string[], n: number) =>
  page.evaluate(
    async ([list, times]) => {
      const out: string[] = [];
      for (let i = 0; i < (times as number); i++)
        for (const id of list as string[]) {
          const res = await fetch(`/tabs/app/fragments/${id}/x`);
          const body = await res.text();
          out.push(res.ok ? `${res.status} ${JSON.parse(body).label}` : `${res.status} ${body}`);
        }
      return out;
    },
    [ids, n] as const,
  );

test("a fragment added in one tab only is served by the shards every tab runs", async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  const ids = oneIdPerShard(Date.now().toString(36));
  await join2(page);
  await expect.poll(() => owned(page)).toBe("0,1");
  const other = await context.newPage();
  await join2(other);
  // One shard each: the other tab runs the shard of one of the two fragment DOs.
  await expect
    .poll(async () => [await owned(page), await owned(other)].sort(), { timeout: 30_000 })
    .toEqual(["0", "1"]);

  const f = await alpha();
  for (const id of ids) await add(page, id, f);
  // Requests from both tabs reach both shards: pages and the fragment DOs, wherever they live.
  for (const p of [page, other]) {
    const answers = await hit(p, ids, 6);
    expect(
      answers.filter((a) => a !== "200 alpha"),
      answers.join("\n"),
    ).toEqual([]);
  }
  // The count is one object's: every request reached the same DO.
  const last = await page.evaluate(
    async (id) => (await (await fetch(`/tabs/app/fragments/${id}/x`)).json()).n,
    ids[1],
  );
  expect(last).toBe(13);
});

test("a tab that opens takes over shards with the origin's fragments, before it adds any", async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  const ids = oneIdPerShard(Date.now().toString(36));
  await join2(page);
  await expect.poll(() => owned(page)).toBe("0,1");
  const f = await alpha();
  for (const id of ids) await add(page, id, f);
  expect(await hit(page, ids, 1)).toEqual(["200 alpha", "200 alpha"]);

  // Requests go on while a second tab joins (and adds nothing): none may fail.
  const failures: string[] = [];
  let stop = false;
  const load = (async () => {
    while (!stop) for (const a of await hit(page, ids, 1)) if (a !== "200 alpha") failures.push(a);
  })();
  const other = await context.newPage();
  await join2(other);
  await expect.poll(() => owned(other), { timeout: 30_000 }).toMatch(/^[01]$/);
  // And from the new tab, whose shard holds fragments it never added.
  for (const a of await hit(other, ids, 4)) if (a !== "200 alpha") failures.push(a);
  stop = true;
  await load;
  expect(failures).toEqual([]);
});

test("a tab that reloads is no longer waited for: the next add returns at once", async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  const [a, b] = oneIdPerShard(Date.now().toString(36));
  await join2(page);
  const other = await context.newPage();
  await join2(other);
  await expect
    .poll(async () => [await owned(page), await owned(other)].sort(), { timeout: 30_000 })
    .toEqual(["0", "1"]);
  const f = await alpha();
  await add(page, a, f);
  // The other tab goes without a word (a reload: no close(), no bye): its presence lock tells.
  await other.reload();
  await other.waitForFunction(() => document.body.dataset.ready === "true");
  const started = Date.now();
  await add(page, b, f);
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(await hit(page, [a, b], 2)).toEqual(Array(4).fill("200 alpha"));
});

test("a fragment updated in one tab is served in its new version by every shard", async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  const ids = oneIdPerShard(Date.now().toString(36));
  await join2(page);
  const other = await context.newPage();
  await join2(other);
  await expect
    .poll(async () => [await owned(page), await owned(other)].sort(), { timeout: 30_000 })
    .toEqual(["0", "1"]);
  const f = await alpha();
  // Both tabs have it; then one tab installs a new version (here: a new LABEL).
  for (const id of ids) for (const p of [page, other]) await add(p, id, f);
  expect(await hit(other, ids, 1)).toEqual(["200 alpha", "200 alpha"]);
  const v2 = {
    ...f,
    config: { ...f.config, vars: { ...(f.config as { vars: object }).vars, LABEL: "alpha-v2" } },
  };
  for (const id of ids) {
    await page.evaluate((i) => (window as any).__removeFragment(i), id);
    await add(page, id, v2);
  }
  // Every shard, the other tab's too, now runs the newer copy.
  for (const p of [page, other])
    expect(await hit(p, ids, 3)).toEqual(Array(6).fill("200 alpha-v2"));
});
