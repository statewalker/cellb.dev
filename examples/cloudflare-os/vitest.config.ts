import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // `.cloudflare-os` is a checkout (or a link to one): never collect its tests.
    exclude: ["**/node_modules/**", ".cloudflare-os/**", ".work/**"],
    testTimeout: 20_000,
  },
});
