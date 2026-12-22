import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { bundleWorkerForBrowser } from "../src/project/browser-bundle.ts";
import { readWranglerConfig } from "../src/project/node-project.ts";

// A project's shards in a browser share one Cache API cache, as `workerd serve` keeps one per
// Worker for all its threads (statewalker/cellb.dev#565): the OPFS directory `<name>-cache`,
// each entry under its Web Lock. Before, each shard kept its own (`<name>-files-<shard>/cache`),
// so a request another shard served missed what this one stored; those entries move in when the
// shard starts.

const page0 = "/labs/shards-cache.html";

test("a project's shards share one Cache API cache; a shard's own entries move in", async ({
  page,
}) => {
  const dir = resolve("e2e-browser/projects/cache-shared");
  const project = {
    config: readWranglerConfig(dir),
    code: await bundleWorkerForBrowser(resolve(dir, "index.js"), { nodeCompat: false }),
  };
  await page.goto(page0);
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const name = `cache-${Date.now().toString(36)}`;
  const run = (shards: number, requests: string[]) =>
    page.evaluate((job) => (window as any).__run(job), { project, shards, name, requests });
  const filesIn = (path: string[]) => page.evaluate((p) => (window as any).__filesIn(p), path);

  // Put through one shard, matched through each of two in turn.
  const two = await run(2, ["/put?key=k&value=v1", "/get?key=k", "/get?key=k"]);
  expect(two.ok, two.error).toBe(true);
  expect(two.answers).toEqual(["put", "v1", "v1"]);
  const entries = await filesIn([`${name}-cache`]);
  expect(entries).toEqual([expect.stringMatching(/^default\/[0-9a-f]{64}$/)]);
  for (const shard of [0, 1]) expect(await filesIn([`${name}-files-${shard}`, "cache"])).toBe(null);

  // One shard, after: it matches it too.
  const one = await run(1, ["/get?key=k"]);
  expect(one.ok, one.error).toBe(true);
  expect(one.answers).toEqual(["v1"]);

  // Kept where an earlier CellB kept it, in shard 1's own files: it moves in when shard 1 starts.
  const entry = entries[0].split("/");
  await page.evaluate(
    ([from, to]) => (window as any).__moveFile(from, to),
    [
      [`${name}-cache`, ...entry],
      [`${name}-files-1`, "cache", ...entry],
    ],
  );
  const moved = await run(2, ["/get?key=k", "/get?key=k"]);
  expect(moved.ok, moved.error).toBe(true);
  expect(moved.answers).toEqual(["v1", "v1"]);
  expect(await filesIn([`${name}-cache`])).toEqual(entries);
  expect(await filesIn([`${name}-files-1`, "cache"])).toBe(null);
});

test("a match's body being read keeps its entry while another runtime replaces it", async ({
  page,
}) => {
  await page.goto(page0);
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const concurrent = (locked: boolean) =>
    page.evaluate((job) => (window as any).__concurrent(job), {
      dir: `cache-c-${locked}-${Date.now().toString(36)}`,
      locked,
    });
  // Under the entries' locks: the put waits until the body was read, which reads it whole.
  expect(await concurrent(true)).toEqual({
    putDoneWhileRead: false,
    read: 1024 * 1024,
    allOld: true,
    status: 204,
    now: [100, 2],
  });
  // Without them, OPFS replaces the file under the read, whose `File` then fails: never another
  // version's bytes, but not the whole body either.
  const unlocked = await concurrent(false);
  expect(unlocked).toMatchObject({ putDoneWhileRead: true, allOld: true, status: 204 });
  expect(unlocked.error).toMatch(/was replaced or removed while it was read/);
  expect(unlocked.read).toBeLessThan(1024 * 1024);
});
