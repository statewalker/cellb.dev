import { defineConfig, devices } from "@playwright/test";

// Chromium: PW_CHROMIUM if set, else Playwright's own. Wasmer packages come from its registry,
// so the browser uses the environment's HTTPS proxy when there is one.
const port = Number(process.env.PW_PORT ?? 5199);
const notebookPort = Number(process.env.PW_NOTEBOOK_PORT ?? 5198);
const proxy = process.env.HTTPS_PROXY
  ? { server: process.env.HTTPS_PROXY, bypass: "localhost,127.0.0.1" }
  : undefined;

export default defineConfig({
  testDir: "e2e-browser",
  timeout: 180_000,
  use: { baseURL: `http://localhost:${port}` },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: { executablePath: process.env.PW_CHROMIUM || undefined, proxy },
      },
    },
  ],
  webServer: [
    {
      // The built projects first: Vite lists its public directory when it starts and learns of
      // later files from its watcher, which can lose one rewritten under it (reported changed,
      // then removed 100 ms later), and Vite then answers its index.html for that file.
      command: `node e2e-browser/build-projects.ts && vite --config e2e-browser/vite.config.ts --port ${port} --strictPort`,
      url: `http://localhost:${port}/`,
      reuseExistingServer: false,
    },
    {
      // the interactive notebook example (e2e-browser/demos.spec.ts)
      command: `vite --config examples/browser-demos/vite.config.ts --port ${notebookPort} --strictPort`,
      url: `http://localhost:${notebookPort}/`,
      reuseExistingServer: !!process.env.PW_REUSE_NOTEBOOK,
    },
  ],
});
