import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { adminFlow, POST_PATH, POST_TITLE } from "../static/admin-flow.ts";

// Astro's build, as `astro build` leaves it (dist/server/wrangler.json, dist/client), run on
// workerd by `wrangler dev`: D1, KV, R2 and the assets are Miniflare's, kept in a temporary
// directory. The same admin flow as in the browser runs against it; then wrangler is restarted
// on that directory and the post is read back. Screenshots go to screenshots/workerd/.
const root = join(import.meta.dirname, "../..");
const config = join(root, "dist/server/wrangler.json");
const shots = join(root, "screenshots/workerd");
mkdirSync(shots, { recursive: true });
const shot = (page: Page, name: string, fullPage = false) =>
  page.screenshot({ path: join(shots, `${name}.png`), fullPage });

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

/** `wrangler dev` on `port`, its state in `persist`; resolves once the site answers. */
async function wranglerDev(
  port: number,
  persist: string,
): Promise<ChildProcess & { output: string[] }> {
  const proc = spawn(
    process.execPath,
    [
      join(root, "node_modules/wrangler/bin/wrangler.js"),
      "dev",
      "--config",
      config,
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--persist-to",
      persist,
      "--show-interactive-dev-session=false",
      "--log-level",
      "warn",
    ],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1" } },
  ) as ChildProcess & { output: string[] };
  proc.output = [];
  const keep = (d: Buffer) => proc.output.push(d.toString());
  proc.stdout?.on("data", keep);
  proc.stderr?.on("data", keep);
  for (let i = 0; i < 600; i++) {
    if (proc.exitCode !== null) break;
    const up = await fetch(`http://127.0.0.1:${port}/robots.txt`).then(
      (r) => r.status < 500,
      () => false,
    );
    if (up) return proc;
    await new Promise((r) => setTimeout(r, 200));
  }
  proc.kill();
  throw new Error(`wrangler dev did not start:\n${proc.output.join("")}`);
}
const stop = (p: ChildProcess) =>
  new Promise<void>((resolve) => {
    if (p.exitCode !== null || p.signalCode !== null) return resolve();
    p.once("exit", () => resolve());
    p.kill("SIGINT");
  });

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
      log,
      shot: (page, name, full) => shot(page, name, full),
      title: "Cells on workerd",
      tagline: "An EmDash site on workerd, under wrangler dev",
      body:
        "This post was written in EmDash's admin and is stored in Miniflare's D1, with its " +
        "featured image in R2, the same build CellB runs in a browser tab.",
    });
    const errors = server.output.join("").match(/^.*\b(Uncaught|✘ \[ERROR\]).*$/gm) ?? [];
    expect(errors).toEqual([]);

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
