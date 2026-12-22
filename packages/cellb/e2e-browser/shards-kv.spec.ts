import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { bundleWorkerForBrowser } from "../src/project/browser-bundle.ts";
import { readWranglerConfig } from "../src/project/node-project.ts";

// Browser shards on one LTX store keep KV's values over 64 KiB beside the cells (`services/kv/`
// of the store's FilesApi), where every shard reads them, as the threads of Node shards keep them
// in their shared files (statewalker/cellb.dev#541). Before, each shard's KV Worker kept the ones
// it wrote in its own files (`<name>-files-<shard>/kv/blobs/`), which no other shard read, and
// the ones a shard kept so move in when it starts.
test("shards on one LTX store read each other's KV values over 64 KiB; a shard's own move in", async ({
  page,
}) => {
  const dir = resolve("e2e-browser/projects/kv-blobs");
  const project = {
    config: readWranglerConfig(dir),
    code: await bundleWorkerForBrowser(resolve(dir, "index.js"), { nodeCompat: false }),
  };
  await page.goto("/labs/shards-kv.html");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const name = `kv-${Date.now().toString(36)}`;
  const run = (shards: number, requests: string[]) =>
    page.evaluate((job) => (window as any).__run(job), { project, shards, name, requests });
  const services = () => page.evaluate(() => (window as any).__services());

  // Put through one shard, read through each of two in turn.
  const two = await run(2, ["/put?key=big&n=100000", "/get?key=big", "/get?key=big"]);
  expect(two.ok, two.error).toBe(true);
  expect(two.answers).toEqual(["put", 100_000, 100_000]);
  const kept = (await services()).filter((p: string) => p.startsWith("/services/kv/"));
  expect(kept).toEqual([expect.stringMatching(/^\/services\/kv\/[^/]+\/b\/[0-9a-f]{64}$/)]);

  // One shard, after: it reads it too.
  const one = await run(1, ["/get?key=big"]);
  expect(one.ok, one.error).toBe(true);
  expect(one.answers).toEqual([100_000]);

  // Kept where an earlier CellB kept it, in shard 0's own files: it moves in when shard 0 starts.
  const path = kept[0].slice("/services/kv/".length);
  await page.evaluate((job) => (window as any).__toShardFiles(job), { name, shard: 0, path });
  expect(await services()).not.toContain(kept[0]);
  const moved = await run(2, ["/get?key=big", "/get?key=big"]);
  expect(moved.ok, moved.error).toBe(true);
  expect(moved.answers).toEqual([100_000, 100_000]);
  expect(await services()).toContain(kept[0]);
  expect(
    await page.evaluate((job) => (window as any).__shardHasBlobs(job), { name, shard: 0 }),
  ).toBe(false);
});
