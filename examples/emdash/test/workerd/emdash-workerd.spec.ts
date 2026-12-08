import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { adminFlow, POST_PATH, POST_TITLE } from "../static/admin-flow.ts";
import { config, errorsOf, freePort, root, stop, wranglerDev } from "./wrangler.ts";

// Astro's build, as `astro build` leaves it (dist/server/wrangler.json, dist/client), run on
// workerd by `wrangler dev`: D1, KV, R2 and the assets are Miniflare's, kept in a temporary
// directory. The same admin flow as in the browser runs against it; then wrangler is restarted
// on that directory and the post is read back. Screenshots go to screenshots/workerd/.
const shots = join(root, "screenshots/workerd");
mkdirSync(shots, { recursive: true });
const shot = (page: Page, name: string, fullPage = false) =>
  page.screenshot({ path: join(shots, `${name}.png`), fullPage });

test("Astro's build on workerd (wrangler dev): EmDash's admin flow, then a restart", async ({
  context,
}) => {
  if (!existsSync(config)) throw new Error("run `pnpm build` first");
  const persist = mkdtempSync(join(tmpdir(), "emdash-workerd-"));
  const port = await freePort();
  const origin = `http://localhost:${port}`;
  let server = await wranglerDev(port, persist);
  try {
    const site = await context.newPage();
    const t0 = Date.now();
    const log = (m: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
    site.on(
      "console",
      (m) => m.type() === "error" && log(`site console: ${m.text().slice(0, 200)}`),
    );
    await adminFlow(context, site, origin, {
      imagesBinding: true,
      log,
      shot: (page, name, full) => shot(page, name, full),
      title: "Cells on workerd",
      tagline: "An EmDash site on workerd, under wrangler dev",
      body:
        "This post was written in EmDash's admin and is stored in Miniflare's D1, with its " +
        "featured image in R2, the same build CellB runs in a browser tab.",
    });
    expect(errorsOf(server)).toEqual([]);

    // A new workerd on the same state: the post comes back from D1, its image from R2.
    await stop(server);
    server = await wranglerDev(port, persist);
    log("wrangler restarted");
    await site.goto(`${origin}${POST_PATH}`);
    await expect(site.getByRole("heading", { name: POST_TITLE })).toBeVisible({
      timeout: 60_000,
    });
    const img = site.locator("main img").first();
    await expect(img).toBeVisible();
    expect(await img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
    await shot(site, "10-site-post-after-restart", true);
  } catch (err) {
    console.log(server.output.join("").slice(-4000));
    for (const [i, p] of context.pages().entries())
      await p.screenshot({ path: join(shots, `failed-${i}.png`), timeout: 10_000 }).catch(() => {});
    throw err;
  } finally {
    await stop(server).catch(() => {});
    rmSync(persist, { recursive: true, force: true });
  }
});
