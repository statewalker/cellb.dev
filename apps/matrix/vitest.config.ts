import { defineConfig } from "vitest/config";

// test/*.test.ts: the Node installation over HTTP. The browser client's tests are Playwright's
// (test/browser, `pnpm test:browser`).
export default defineConfig({
  test: {
    include: ["test/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // matrix-workers logs every request and sync step; keep the errors only.
    onConsoleLog: (_log, type) => type === "stderr",
  },
});
