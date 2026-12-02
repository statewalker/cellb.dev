import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "e2e/**/*.test.ts"],
    // One S3 bucket per run (and a RustFS of its own unless RUSTFS_ENDPOINT is set).
    globalSetup: ["test/test-bucket.ts"],
    // The suite runs on Node 22's async_hooks knowingly: no warning per worker.
    env: { CELLB_ASYNC_HOOKS_OK: "1" },
  },
});
