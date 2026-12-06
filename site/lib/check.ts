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
      readFileSync(
        new URL("../../apps/website/src/generated/examples.json", import.meta.url),
        "utf8",
      ),
    ) as Example[]
  ).map((e) => [e.name, e]),
);

export default async function check({ page, path }: CheckContext) {
  const example = examples.get(/^\/examples\/([^/]+)\/$/.exec(path)?.[1] ?? "");
  if (!example) return;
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
    throw new Error(`${example.name}: ${status} (not a known difference)`);
}
