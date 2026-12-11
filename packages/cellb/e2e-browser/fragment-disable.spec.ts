import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { bundleWorkerForBrowser } from "../src/node.ts";
import { parseJsonc } from "../src/project/jsonc.ts";
import { routerCode } from "./router-code.ts";

// statewalker/statewalker-platform#135: once `disable(id)` resolves, every request to the fragment
// answers 503 until it is enabled again, however the ServiceWorker and the shards interleave: a
// router that acknowledges the table late, a restarted router that has no table yet, a router that
// routes on a stale table. The requests reach the fragment through the tests' router, the pool's
// ingress (statewalker/cellb.dev#447): a disabled fragment's binding is unavailable in every shard
// once `disable` resolves, and the router answers 503 for it.

const FIXTURES = join(import.meta.dirname, "../test/fixtures/fragments");

async function alpha() {
  const dir = join(FIXTURES, "alpha");
  return {
    config: parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")) as object,
    code: await bundleWorkerForBrowser(join(dir, "worker.js")),
  };
}

async function openPool(page: Page) {
  await page.goto("/tabs/index.html");
  await page.waitForFunction(
    () => document.body.dataset.ready === "true" || document.body.dataset.error,
  );
  expect(await page.evaluate(() => document.body.dataset.error ?? null)).toBeNull();
  await page.evaluate((job) => (window as any).__joinFragments(job), {
    shards: 2,
    router: await routerCode(),
  });
  await expect
    .poll(() => page.evaluate(() => document.body.dataset.fragmentsOwned ?? ""))
    .toBe("0,1");
}

async function withFragment(page: Page) {
  const id = `alpha-${Date.now().toString(36)}`;
  await openPool(page);
  await page.evaluate((job) => (window as any).__addFragment(job), { id, ...(await alpha()) });
  expect((await get(page, id)).status).toBe(200);
  return id;
}

const call = (page: Page, name: string, id: string) =>
  page.evaluate(([n, i]) => (window as any)[n](i), [name, id] as const);

/** A POST to the fragment, as the notes view sends one. */
const get = (page: Page, id: string) =>
  page.evaluate(async (i) => {
    const res = await fetch(`/tabs/app/fragments/${i}/x`, { method: "POST", body: "{}" });
    return { status: res.status, body: await res.text() };
  }, id);

/** Disables the fragment and posts to it as soon as the disable resolves. */
const disableThenPost = (page: Page, id: string) =>
  page.evaluate(async (i) => {
    await (window as any).__disableFragment(i);
    const res = await fetch(`/tabs/app/fragments/${i}/x`, { method: "POST", body: "{}" });
    return { status: res.status, body: await res.text() };
  }, id);

/** A test hook of the ServiceWorker (pages/tabs/sw.ts). */
const toServiceWorker = (page: Page, message: Record<string, unknown>) =>
  page.evaluate(
    (m) =>
      new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = () => resolve(true);
        navigator.serviceWorker.controller?.postMessage(m, [port2]);
      }),
    message,
  );

test("a request right after disable() answers 503, every time", async ({ page }) => {
  test.setTimeout(240_000);
  const id = await withFragment(page);
  for (let i = 0; i < 50; i++) {
    expect(await disableThenPost(page, id), `iteration ${i}`).toMatchObject({ status: 503 });
    await call(page, "__enableFragment", id);
  }
  expect((await get(page, id)).status).toBe(200);
});

test("disable() waits for a router that acknowledges the table later than 2 s", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const id = await withFragment(page);
  for (let i = 0; i < 5; i++) {
    // The tables the tab sends in the next 2.5 s are lost: the first announce gets no answer.
    await toServiceWorker(page, { type: "test:drop-tables", ms: 2_500 });
    expect(await disableThenPost(page, id), `iteration ${i}`).toEqual({
      status: 503,
      body: `fragment "${id}" is unavailable`,
    });
    await call(page, "__enableFragment", id);
  }
});

test("a restarted router answers 503 for a disabled fragment, though the tab answers late", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const id = await withFragment(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("ServiceWorker.enable");
  await call(page, "__disableFragment", id);
  for (let i = 0; i < 10; i++) {
    await cdp.send("ServiceWorker.stopAllWorkers");
    // The page's thread is busy for a second after it sends the request: the restarted router asks
    // for the tables, and the answer comes after its first wait (500 ms).
    const answer = await page.evaluate(async (i) => {
      const res = fetch(`/tabs/app/fragments/${i}/x`, { method: "POST", body: "{}" });
      for (const until = Date.now() + 1_000; Date.now() < until; );
      const r = await res;
      return { status: r.status, body: await r.text() };
    }, id);
    expect(answer, `iteration ${i}`).toMatchObject({ status: 503 });
  }
  await call(page, "__enableFragment", id);
  expect((await get(page, id)).status).toBe(200);
});

test("a shard asked for a fragment disabled there answers 503, not 404", async ({ page }) => {
  test.setTimeout(120_000);
  const id = await withFragment(page);
  // The router keeps the table where the fragment is enabled: requests reach the shards.
  await toServiceWorker(page, { type: "test:swallow-tables", on: true });
  for (let i = 0; i < 3; i++) {
    expect(await disableThenPost(page, id), `iteration ${i}`).toEqual({
      status: 503,
      body: `fragment "${id}" is unavailable`,
    });
    await call(page, "__enableFragment", id);
  }
  await toServiceWorker(page, { type: "test:swallow-tables", on: false });
});

test("disable() fails, and the fragment keeps running, when no router takes the table", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const id = await withFragment(page);
  await toServiceWorker(page, { type: "test:drop-tables", ms: 20_000 });
  const failed = await page.evaluate(
    (i) =>
      (window as any).__disableFragment(i).then(
        () => "resolved",
        (e: Error) => e.message,
      ),
    id,
  );
  expect(failed).toContain("did not take this tab's fragment table");
  await toServiceWorker(page, { type: "test:drop-tables", ms: 0 });
  expect((await get(page, id)).status).toBe(200);
  expect(await disableThenPost(page, id)).toMatchObject({ status: 503 });
});
