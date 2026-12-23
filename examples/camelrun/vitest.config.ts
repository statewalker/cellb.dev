import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // `.camelrun` is a checkout (or a link to one): never collect its tests.
    exclude: ["**/node_modules/**", ".camelrun/**", ".work/**"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
