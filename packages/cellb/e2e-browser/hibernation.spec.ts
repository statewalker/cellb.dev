// Hibernation in a browser (statewalker/cellb.dev#435): idle objects are evicted by the runtime's
// own sweep, in real time, and come back properly on their next event. The scenarios run in a
// Dedicated Worker on SQLite WASM and OPFS (pages/hibernation/hibernation-worker.ts).
import { expect, type Page, test } from "@playwright/test";

const run = async (page: Page, scenario: string) => {
  await page.goto("/hibernation/");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  // biome-ignore lint/suspicious/noExplicitAny: the page's test hook
  return page.evaluate((s) => (window as any).__scenario(s), scenario) as Promise<any>;
};

test("by default an idle object is evicted after 10 s: memory goes, KV and SQL stay", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const r = await run(page, "defaultTimeout");
  expect(r.defaultMs).toBe(10_000);
  expect(r.first).toEqual({ memory: 1, kv: 1, sql: 1, constructed: 1 });
  expect(r.second).toEqual({ memory: 1, kv: 2, sql: 2, constructed: 2 });
});

test("a tuned timeout evicts; false keeps the object in memory", async ({ page }) => {
  const r = await run(page, "storage");
  expect(r.first).toEqual({ memory: 1, kv: 1, sql: 1, constructed: 1 });
  expect(r.evicted).toEqual({ memory: 1, kv: 2, sql: 2, constructed: 2 });
  expect(r.off).toEqual({ memory: 2, kv: 2, sql: 2, constructed: 1 });
});

test("an alarm set before eviction fires and wakes the object", async ({ page }) => {
  const r = await run(page, "alarm");
  expect(r.beforeAlarm).toEqual({ constructed: 1, alarms: 0 });
  expect(r.alarms).toEqual([{ memory: 0, constructed: 2 }]);
});

test("the constructor runs again, and its blockConcurrencyWhile holds events back", async ({
  page,
}) => {
  const r = await run(page, "constructorAgain");
  expect(r.first).toBe(1);
  expect(r.woken).toEqual([2, 2]);
  expect(r.constructed).toBe(2);
});

test("hibernatable WebSockets stay open across eviction, with their attachments", async ({
  page,
}) => {
  const r = await run(page, "webSockets");
  expect(r.one).toEqual({ msg: "one", name: "ada", constructed: 1, sockets: 1 });
  expect(r.two).toEqual({ msg: "two", name: "ada", constructed: 2, sockets: 1 });
});

test("an event in flight is never evicted", async ({ page }) => {
  const r = await run(page, "inFlight");
  expect(r.memory).toBe(1);
  expect(r.after.constructed).toBe(1);
});

test("a response body still streaming keeps the object in memory", async ({ page }) => {
  const r = await run(page, "stream");
  expect(r).toEqual({ chunk: "a", whileStreaming: "1", done: true, afterStream: "2" });
});

test("an RPC stub held by another object works after its target was evicted and woken", async ({
  page,
}) => {
  const r = await run(page, "rpc");
  expect(r.first).toEqual({ n: 1, memory: 1, constructed: 1, caller: 1 });
  expect(r.woken).toEqual({ n: 2, memory: 1, constructed: 2, caller: 1 });
});
