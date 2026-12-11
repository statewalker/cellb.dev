import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { idFromName, namespaceKey } from "../src/core/id.ts";
import { bundleWorkerForBrowser } from "../src/node.ts";
import { parseJsonc } from "../src/project/jsonc.ts";

// The browser fragment host's app-runtime route (statewalker/cellb.dev#443): the ServiceWorker
// sends /tabs/app/runtimes/<user>/<name>/… to the fragment host's shard pool, and a shard sends it
// straight to idFromName("<user>/<name>") of the configured app-runtime class, wherever the
// object's shard is. Nothing under /runtimes/ reaches another class.

const FIXTURES = join(import.meta.dirname, "../test/fixtures/fragments");

async function fixture(name: "kernel" | "alpha") {
  const dir = join(FIXTURES, name);
  return {
    config: parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")) as object,
    code: await bundleWorkerForBrowser(join(dir, "worker.js")),
  };
}

/** A pool of two shards with the kernel fixture as fragment `id`, its APP_RUNTIME the app runtimes. */
async function openPool(page: Page, opts: { appRuntime: boolean }) {
  const kernel = `kernel-${Date.now().toString(36)}`;
  await page.goto("/tabs/index.html");
  await page.waitForFunction(
    () => document.body.dataset.ready === "true" || document.body.dataset.error,
  );
  expect(await page.evaluate(() => document.body.dataset.error ?? null)).toBeNull();
  await page.evaluate(
    // biome-ignore lint/suspicious/noExplicitAny: the page's test hook
    (job) => (window as any).__joinFragments(job),
    {
      shards: 2,
      ...(opts.appRuntime ? { appRuntime: { fragment: kernel, binding: "APP_RUNTIME" } } : {}),
    },
  );
  await expect
    .poll(() => page.evaluate(() => document.body.dataset.fragmentsOwned ?? ""))
    .toBe("0,1");
  await page.evaluate(
    // biome-ignore lint/suspicious/noExplicitAny: the page's test hook
    (job) => (window as any).__addFragment(job),
    { id: kernel, ...(await fixture("kernel")) },
  );
  return kernel;
}

const get = (page: Page, path: string) =>
  page.evaluate(async (p) => {
    const res = await fetch(`/tabs/app/${p}`);
    return { status: res.status, body: await res.text() };
  }, path);

const json = async (page: Page, path: string) => {
  const res = await get(page, path);
  expect(res.status, res.body).toBe(200);
  return JSON.parse(res.body) as Record<string, unknown>;
};

const idOf = (name: string) => idFromName(namespaceKey("kernel", "AppRuntime"), name).toString();

test("HTTP and a socket reach idFromName(<user>/<name>); two names stay apart", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await openPool(page, { appRuntime: true });
  const seen = await json(page, "runtimes/alice/work/notes/1?q=2");
  expect(seen).toMatchObject({
    class: "AppRuntime",
    name: "alice/work",
    path: "/notes/1",
    search: "?q=2",
    n: 1,
  });
  expect(seen.id).toBe(idOf("alice/work"));
  expect(await json(page, "runtimes/alice/work")).toMatchObject({ path: "/", n: 2 });
  const bob = await json(page, "runtimes/bob/work/x");
  expect(bob).toMatchObject({ name: "bob/work", n: 1 });
  expect(bob.id).toBe(idOf("bob/work"));
  expect(await json(page, "runtimes/alice/work/x")).toMatchObject({ n: 3 });

  const socket = (project: string, message: string) =>
    page.evaluate(
      // biome-ignore lint/suspicious/noExplicitAny: the page's test hook
      ([p, m]) => (window as any).__socket("/ws", m, p),
      [project, message] as const,
    );
  const a = JSON.parse(await socket("runtimes/alice/work", "hi"));
  expect(a).toMatchObject({ class: "AppRuntime", name: "alice/work", message: "hi" });
  expect(a.id).toBe(idOf("alice/work"));
  const b = JSON.parse(await socket("runtimes/bob/work", "yo"));
  expect(b).toMatchObject({ name: "bob/work", message: "yo" });
  expect(b.id).toBe(idOf("bob/work"));
});

test("nothing under /runtimes/ reaches another class", async ({ page }) => {
  test.setTimeout(120_000);
  const kernel = await openPool(page, { appRuntime: true });
  // A fragment instance's name, `<app runtime>/<fragment id>`, is a path inside the app runtime.
  expect(await json(page, `runtimes/alice/work/${kernel}/x`)).toMatchObject({
    class: "AppRuntime",
    name: "alice/work",
    path: `/${kernel}/x`,
  });
  // The fragment's own entry stays at /fragments/.
  expect(await json(page, `fragments/${kernel}/x`)).toMatchObject({ class: "Fragment" });
  for (const path of [
    "runtimes/alice%2Fwork/x/y",
    "runtimes/alice/work%2Fextra/x",
    "runtimes//work/x",
    "runtimes/alice",
    "runtimes/alice/",
    "runtimes/%E0/work/x",
  ])
    expect((await get(page, path)).status, path).toBe(404);
});

test("404 without a configured app runtime", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const kernel = await openPool(page, { appRuntime: false });
  expect((await get(page, "runtimes/alice/work/x")).status).toBe(404);
  expect(await json(page, `fragments/${kernel}/x`)).toMatchObject({ class: "Fragment" });
});

test("503 while the app runtimes' fragment is disabled; routes again once enabled", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const kernel = await openPool(page, { appRuntime: true });
  expect(await json(page, "runtimes/alice/work/x")).toMatchObject({ n: 1 });
  // biome-ignore lint/suspicious/noExplicitAny: the page's test hook
  await page.evaluate((id) => (window as any).__disableFragment(id), kernel);
  expect((await get(page, "runtimes/alice/work/x")).status).toBe(503);
  // biome-ignore lint/suspicious/noExplicitAny: the page's test hook
  await page.evaluate((id) => (window as any).__enableFragment(id), kernel);
  expect(await json(page, "runtimes/alice/work/x")).toMatchObject({ n: 2 });
});

test("still routes after the app runtime hibernated and woke: its socket and HTTP", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await openPool(page, { appRuntime: true });
  const first = await json(page, "runtimes/alice/work/x");
  const socket = (await page.evaluate(
    // biome-ignore lint/suspicious/noExplicitAny: the page's test hook
    (p) => (window as any).__openSocket(p),
    "/tabs/app/runtimes/alice/work/ws",
  )) as number;
  const ask = async (m: string) =>
    JSON.parse(
      await page.evaluate(
        // biome-ignore lint/suspicious/noExplicitAny: the page's test hook
        ([s, msg]) => (window as any).__askSocket(s, msg),
        [socket, m] as const,
      ),
    ) as Record<string, unknown>;
  const before = await ask("before");
  expect(before).toMatchObject({ name: "alice/work", id: first.id });
  // Hibernation is on by default (10 s, swept every second): idle past it, the object is evicted.
  await page.waitForTimeout(16_000);
  const woke = await ask("after");
  expect(woke).toMatchObject({ name: "alice/work", message: "after", id: first.id });
  expect(woke.built).toBe((before.built as number) + 1);
  expect(await json(page, "runtimes/alice/work/x")).toMatchObject({ n: 2, id: first.id });
  // biome-ignore lint/suspicious/noExplicitAny: the page's test hook
  await page.evaluate((s) => (window as any).__closeSocket(s), socket);
});
