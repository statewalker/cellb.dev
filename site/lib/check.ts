// `sw-site check` runs this on every page once its cells ran (site.json `check`). On a
// conformance page it presses Run, as a reader would, and fails unless every answer is the one
// celld (or workerd) recorded; a scenario marked as a known difference only has to run.
import { readFileSync } from "node:fs";
import type { CheckContext } from "@statewalker/site-astro/check";

interface Example {
  name: string;
  seconds: number;
  knownGap?: string;
}

const examples = new Map(
  (
    JSON.parse(
      readFileSync(new URL("../.cache/examples/examples.json", import.meta.url), "utf8"),
    ) as Example[]
  ).map((e) => [e.name, e]),
);

/**
 * What an example does on purpose, as the browser reports it. workerd's worker-loader test
 * aborts dynamic workers (`abortIsolate()`, a `ctx.abort("self-destruct")`, run by
 * `wd-worker-loader` and its cases left out by `wd-worker-loader-gaps`), and CellB logs each
 * abort; the sqlite module error comes from the gaps' scenario, a known difference.
 */
const EXPECTED: Record<string, { console?: RegExp[]; pageError?: RegExp[] }> = {
  "wd-worker-loader": {
    console: [/aborted its isolate/, /^Uncaught Error: self-destruct/],
    pageError: [/^self-destruct$/],
  },
  // console-levels writes at each level on purpose, its errors among them (statewalker/cellb.dev#537).
  "console-levels": {
    console: [/^error line %d of %s 2 two$/, /^\{desk: a desk, drawers: /, /^the object errs$/],
  },
  // loader-own-flags' loaded Worker throws from an event listener on purpose: with its own
  // spec_compliant_dispatch_exceptions it is reported as the Worker's uncaught exception, as on
  // workerd (statewalker/cellb.dev#600), under the loaded Worker's label, which has a space.
  "loader-own-flags": {
    console: [/^\[cellb\] loaded Worker: Uncaught Error: listener boom/],
  },
  "wd-worker-loader-gaps": {
    console: [/aborted its isolate/, /^Exception loading sqlite3 module/],
    pageError: [/^self-destruct$/],
  },
};

/**
 * An exception that failed a request (d1's `exec()` of a statement split over lines,
 * worker-details' throwing handlers): workerd serve logs it on its stderr and answers 500, and
 * CellB logs the same line on the console (`reportUncaught`, in
 * packages/cellb/src/core/worker-rejections.ts). The 500 is one of the answers compared, so the
 * line is expected on every conformance page.
 */
const UNCAUGHT = /^\[cellb\] \S+: Uncaught /;

export default async function check({ page, path, expect }: CheckContext) {
  if (path === "/") return checkCounterDemo(page);
  const example = examples.get(/^\/compatibility\/conformance\/([^/]+)\/$/.exec(path)?.[1] ?? "");
  if (!example) return;
  expect("console", UNCAUGHT);
  for (const message of EXPECTED[example.name]?.console ?? []) expect("console", message);
  for (const message of EXPECTED[example.name]?.pageError ?? []) expect("page-error", message);
  await page.click(".cr-button");
  const panel = page.locator("[data-run]");
  await page.waitForFunction(
    () => {
      const state = document.querySelector<HTMLElement>("[data-run]")?.dataset.state;
      return state === "same" || state === "differs" || state === "failed";
    },
    undefined,
    { timeout: (example.seconds + 60) * 1000 },
  );
  const state = await panel.getAttribute("data-state");
  const status = (await page.textContent("[data-run-status]")) ?? "";
  if (state === "failed") throw new Error(`${example.name}: ${status}`);
  if (state === "differs" && !example.knownGap)
    throw new Error(
      `${example.name}: ${status} (not a known difference)\n${await differingLines(page)}`,
    );
}

/**
 * The lines of each answer that differs from the recorded one, the recorded line first, so a
 * failed check says what CellB answered (the panel's rows: recorded, then CellB's).
 */
async function differingLines(page: Page): Promise<string> {
  const rows = await page.$$eval(".cr-row", (rows) =>
    rows
      .filter((r) => r.querySelector(".cr-differs"))
      .map((r) => ({
        title: r.querySelector(".cr-row-title")?.textContent ?? "",
        texts: [...r.querySelectorAll(".cr-pre")].map((p) => p.textContent ?? ""),
      })),
  );
  const out: string[] = [];
  for (const { title, texts } of rows) {
    const [theirs = "", ours = ""] = texts.map((t) => t.split("\n"));
    out.push(`  ${title}:`);
    for (let i = 0; i < Math.max(theirs.length, ours.length); i++)
      if (theirs[i] !== ours[i])
        out.push(`    recorded: ${theirs[i] ?? ""}`, `    cellb:    ${ours[i] ?? ""}`);
  }
  return out.join("\n");
}

type Page = CheckContext["page"];

/**
 * The home page's counter cards, as a reader uses them: the buttons change the stored count, a
 * second tab of the site shows the first one's clicks and its own reach the first, and a reload
 * finds the counts where they were.
 */
async function checkCounterDemo(page: Page) {
  const ready = (p: Page) =>
    p.waitForSelector("[data-counter-demo][data-ready]", { timeout: 20_000 });
  const count = async (p: Page, name: string) =>
    Number(await p.textContent(`[data-counter="${name}"]`));
  const press = (p: Page, label: string) =>
    p.getByRole("button", { name: label, exact: true }).click();
  const until = async (p: Page, name: string, n: number) => {
    try {
      await p.waitForFunction(
        ([name, n]) =>
          document.querySelector(`[data-counter="${name}"]`)?.textContent === String(n),
        [name, n] as const,
        { timeout: 10_000 },
      );
    } catch {
      throw new Error(`counter ${name}: ${await count(p, name)}, expected ${n}`);
    }
  };

  await ready(page);
  for (const name of ["alpha", "beta", "gamma"]) await until(page, name, 0); // a first visit
  await press(page, "Increase alpha");
  await until(page, "alpha", 1);
  await press(page, "Increase alpha");
  await press(page, "Increase alpha");
  await until(page, "alpha", 3);
  await press(page, "Decrease alpha");
  await until(page, "alpha", 2);
  await press(page, "Decrease beta");
  await until(page, "beta", -1);
  await press(page, "Reset beta");
  await until(page, "beta", 0);

  // A second tab: it reads the counts through the first one, which runs the Worker.
  const second = await page.context().newPage();
  try {
    await second.goto(page.url());
    await ready(second);
    await until(second, "alpha", 2);
    await press(second, "Increase gamma");
    await until(second, "gamma", 1);
    await until(page, "gamma", 1); // the first tab follows the second's click
    await press(page, "Increase alpha");
    await until(second, "alpha", 3); // and the other way
  } finally {
    await second.close();
  }

  // A reload: the counts come back from the browser's storage.
  await page.reload();
  await ready(page);
  await until(page, "alpha", 3);
  await until(page, "beta", 0);
  await until(page, "gamma", 1);
}
