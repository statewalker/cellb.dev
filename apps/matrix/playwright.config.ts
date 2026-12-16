import { existsSync, mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, defineConfig, devices } from "@playwright/test";

/** PW_CHROMIUM, else Playwright's own Chromium. */
function chromeBinary(): string | undefined {
  if (process.env.PW_CHROMIUM) return process.env.PW_CHROMIUM;
  try {
    if (existsSync(chromium.executablePath())) return undefined;
  } catch {
    // not installed
  }
  return existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined;
}
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

const executablePath = chromeBinary();
// Worker processes load this config again: they reuse the ports through the environment.
process.env.PW_PORT ??= String(await freePort());
process.env.MATRIX_NODE_PORT ??= String(await freePort());
process.env.MATRIX_NODE_DATA ??= mkdtempSync(join(tmpdir(), "matrix-on-cellb-"));
const port = Number(process.env.PW_PORT);
const nodePort = Number(process.env.MATRIX_NODE_PORT);

// Two installations of the same homeserver, used by the same browser client (browser/client.html):
// - CellB in this browser: the host page (/__cellb/) runs it, the ServiceWorker routes to it;
// - CellB in Node: `node/serve.ts`, a second web server on its own port.
// Run `pnpm build:browser` first (the browser installation's bundle and ServiceWorker).
export default defineConfig({
  testDir: "test/browser",
  outputDir: "test-results",
  timeout: 180_000,
  expect: { timeout: 30_000 },
  use: { baseURL: `http://localhost:${port}` },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: executablePath
          ? { executablePath, args: ["--no-sandbox", "--disable-gpu", "--no-zygote"] }
          : {},
      },
    },
  ],
  webServer: [
    {
      command: `node node_modules/vite/bin/vite.js --config browser/vite.config.ts --port ${port} --strictPort`,
      url: `http://localhost:${port}/__cellb/client.html`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: `node node_modules/tsx/dist/cli.mjs node/serve.ts`,
      url: `http://127.0.0.1:${nodePort}/_matrix/client/versions`,
      env: { PORT: String(nodePort), DATA: process.env.MATRIX_NODE_DATA },
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
