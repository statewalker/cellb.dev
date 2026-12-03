import { defineConfig } from "vitest/config";

// `test/`: the todo-app on cellb (pnpm test). `tck/`: Lunora's celld conformance run on cellb
// (pnpm test:tck), slower (one leg waits for a cron tick).
export default defineConfig({
  test: {
    include: process.env.LUNORA_TCK ? ["tck/**/*.test.ts"] : ["test/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
