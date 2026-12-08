import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";

/** The example's directory, and Astro's build output that wrangler runs. */
export const root = join(import.meta.dirname, "../..");
export const config = join(root, "dist/server/wrangler.json");

export const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

export type Wrangler = ChildProcess & { output: string[] };

/** `wrangler dev` on `port`, its state in `persist`; resolves once the site answers. */
export async function wranglerDev(port: number, persist: string): Promise<Wrangler> {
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
  ) as Wrangler;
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

export const stop = (p: ChildProcess) =>
  new Promise<void>((resolve) => {
    if (p.exitCode !== null || p.signalCode !== null) return resolve();
    p.once("exit", () => resolve());
    p.kill("SIGINT");
  });

/**
 * The uncaught errors and wrangler errors in its output, except failed DNS lookups: without
 * network access the template's seed cannot download its sample images (unsplash.com), which
 * workerd logs as errors (README, "What will surprise you").
 */
export const errorsOf = (w: Wrangler) =>
  (w.output.join("").match(/^.*(Uncaught|✘ \[ERROR\]).*$/gm) ?? []).filter(
    (line) => !line.includes("failed to lookup address information"),
  );
