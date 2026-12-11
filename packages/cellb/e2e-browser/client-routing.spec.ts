import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { bundleWorkerForBrowser } from "../src/node.ts";
import { parseJsonc } from "../src/project/jsonc.ts";
import { type ClientTarget, clientRoutingScenario } from "../test/client-routing-scenario.ts";
import { startWorkerdFragments } from "../test/workerd-fragments.ts";

// Routing is the client's code, the same on workerd and in CellB's browser fragment host
// (statewalker/cellb.dev#447). The ServiceWorker sends the pool's requests (/tabs/app/fragments/…)
// to its shards, and a shard hands each to the ingress fragment's Worker with its URL unchanged:
// the fixtures of test/fixtures/ingress route it, as they do on workerd and on Node.

const FIXTURES = join(import.meta.dirname, "../test/fixtures/ingress");
const BASE = "/tabs/app/fragments/";

/** A fixture as the tabs add it, its BASE var set to the pool's mount. */
async function fixture(id: "front" | "kernel" | "notes") {
  const dir = join(FIXTURES, id);
  const config = parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")) as {
    vars?: Record<string, string>;
  };
  if (config.vars?.BASE) config.vars = { ...config.vars, BASE };
  return { config, code: await bundleWorkerForBrowser(join(dir, "worker.js")) };
}

async function openPool(page: Page, opts: { ingress?: string | null } = { ingress: "front" }) {
  await page.goto("/tabs/index.html");
  await page.waitForFunction(
    () => document.body.dataset.ready === "true" || document.body.dataset.error,
  );
  expect(await page.evaluate(() => document.body.dataset.error ?? null)).toBeNull();
  // biome-ignore lint/suspicious/noExplicitAny: the page's test hook
  await page.evaluate((job) => (window as any).__joinFragments(job), { shards: 2, ...opts });
  await expect
    .poll(() => page.evaluate(() => document.body.dataset.fragmentsOwned ?? ""))
    .toBe("0,1");
  for (const id of ["front", "kernel", "notes"] as const)
    await page.evaluate(
      // biome-ignore lint/suspicious/noExplicitAny: the page's test hook
      (job) => (window as any).__addFragment(job),
      { id, ...(await fixture(id)) },
    );
}

const get = (page: Page, path: string) =>
  page.evaluate(async (p) => {
    const res = await fetch(p);
    return { status: res.status, body: await res.text() };
  }, path);

const openSocket = (page: Page, path: string) =>
  // biome-ignore lint/suspicious/noExplicitAny: the page's test hook
  page.evaluate((p) => (window as any).__openSocket(p), path) as Promise<number>;
const askSocket = (page: Page, socket: number, message: string) =>
  page.evaluate(
    // biome-ignore lint/suspicious/noExplicitAny: the page's test hook
    ([s, m]) => (window as any).__askSocket(s, m),
    [socket, message] as const,
  ) as Promise<string>;
const closeSocket = (page: Page, socket: number) =>
  // biome-ignore lint/suspicious/noExplicitAny: the page's test hook
  page.evaluate((s) => (window as any).__closeSocket(s), socket);

const pageTarget = (page: Page): ClientTarget => ({
  get: (path) => get(page, path),
  async ask(path, message) {
    const socket = await openSocket(page, path);
    try {
      return await askSocket(page, socket, message);
    } finally {
      await closeSocket(page, socket);
    }
  },
});

/** workerd's transcript, the reference: the same fixtures at `/`. */
async function workerdTranscript() {
  const workerd = await startWorkerdFragments(
    {
      front: join(FIXTURES, "front"),
      kernel: join(FIXTURES, "kernel"),
      notes: join(FIXTURES, "notes"),
    },
    "front",
  );
  try {
    return await clientRoutingScenario({
      async get(path) {
        const res = await fetch(`${workerd.origin}${path}`);
        return { status: res.status, body: await res.text() };
      },
      ask: (path, message) =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`${workerd.origin.replace(/^http/, "ws")}${path}`);
          ws.onopen = () => ws.send(message);
          ws.onmessage = (e) => {
            resolve(String(e.data));
            ws.close();
          };
          ws.onerror = () => reject(new Error("socket failed"));
        }),
    });
  } finally {
    await workerd.stop();
  }
}

test("the same transcript as workerd: URLs unchanged, names apart, HTTP and sockets", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const expected = await workerdTranscript();
  await openPool(page);
  expect(await clientRoutingScenario(pageTarget(page), BASE)).toEqual(expected);
  // The object sees the URL as the page sent it, the pool's mount included.
  const seen = JSON.parse((await get(page, `${BASE}runtimes/alice/work/x?y=1`)).body);
  expect(seen).toMatchObject({ path: `${BASE}runtimes/alice/work/x`, search: "?y=1" });
});

test("503 while the ingress is disabled; routed again once enabled", async ({ page }) => {
  test.setTimeout(120_000);
  await openPool(page);
  expect((await get(page, `${BASE}runtimes/alice/work/x`)).status).toBe(200);
  // biome-ignore lint/suspicious/noExplicitAny: the page's test hook
  await page.evaluate(() => (window as any).__disableFragment("front"));
  expect((await get(page, `${BASE}runtimes/alice/work/x`)).status).toBe(503);
  // biome-ignore lint/suspicious/noExplicitAny: the page's test hook
  await page.evaluate(() => (window as any).__enableFragment("front"));
  expect((await get(page, `${BASE}runtimes/alice/work/x`)).status).toBe(200);
});

test("without an ingress the pool answers 404", async ({ page }) => {
  test.setTimeout(120_000);
  await openPool(page, { ingress: null });
  expect((await get(page, `${BASE}runtimes/alice/work/x`)).status).toBe(404);
});

test("still routed after the app runtime hibernated and woke: its socket and HTTP", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await openPool(page);
  const first = JSON.parse((await get(page, `${BASE}runtimes/alice/work/x`)).body);
  const socket = await openSocket(page, `${BASE}runtimes/alice/work/ws`);
  const before = JSON.parse(await askSocket(page, socket, "before"));
  expect(before).toMatchObject({ name: "alice/work", id: first.id });
  // Hibernation is on by default (10 s, swept every second): idle past it, the object is evicted.
  await page.waitForTimeout(16_000);
  const woke = JSON.parse(await askSocket(page, socket, "after"));
  expect(woke).toMatchObject({ name: "alice/work", message: "after", id: first.id });
  expect(woke.built).toBe(before.built + 1);
  const again = JSON.parse((await get(page, `${BASE}runtimes/alice/work/x`)).body);
  expect(again).toMatchObject({ n: 2, id: first.id });
  await closeSocket(page, socket);
});
