// The same app in Chromium: `cellb build` wrote it to browser/public/app, a Dedicated Worker loads
// it with cellb's browser loadProject (SQLite WASM on OPFS), and the page drives it (browser/main.ts).
import { expect, type Page, test } from "@playwright/test";

type Todo = { text: string };
const app = <T>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => (window as any).__app[f as string](...(a as unknown[])), [
    fn,
    args,
  ] as const) as Promise<T>;

test("Lunora's todo-app (celld target) on cellb in Chromium", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (m) =>
    m.type() === "error" ? errors.push(`${m.text()} ${m.location().url}`) : undefined,
  );
  await page.goto("/");
  await expect(page.locator("body[data-ready=true]")).toBeAttached();
  const data = `todo-${Date.now()}`;

  // Loads with nothing unsupported; todos:add and todos:list answer over POST /_lunora/rpc.
  expect(await app<string[]>(page, "start", data)).toEqual([]);
  expect(typeof (await app<string>(page, "rpc", "todos:add", { text: "first" }))).toBe("string");
  expect((await app<Todo[]>(page, "rpc", "todos:list")).map((t) => t.text)).toEqual(["first"]);

  // A second client subscribed on /_lunora/ws receives the new list after a mutation.
  const live = await app<{ seen: string[][]; sockets: string[]; status: string }>(
    page,
    "live",
    "live",
  );
  expect(live.seen[0]).toEqual(["first"]);
  expect(live.seen.at(-1)).toEqual(["live", "first"]);
  expect(live.sockets).toContain("/_lunora/ws");
  expect(live.status).toBe("connected");

  // The data survives a restart: a new worker, a new runtime, the same OPFS storage.
  await app(page, "stop");
  await app(page, "start", data);
  expect((await app<Todo[]>(page, "rpc", "todos:list")).map((t) => t.text)).toEqual([
    "live",
    "first",
  ]);
  await app(page, "stop");
  expect(errors).toEqual([]);
});
