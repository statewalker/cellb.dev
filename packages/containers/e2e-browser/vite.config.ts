import { defineConfig, searchForWorkspaceRoot } from "vite";

export default defineConfig({
  root: `${import.meta.dirname}/pages`,
  publicDir: `${import.meta.dirname}/../e2e-public`,
  plugins: [
    {
      // SharedArrayBuffer (Wasmer's workers, the filesystem bridge) needs cross-origin isolation.
      name: "cross-origin-isolation",
      configureServer(server) {
        server.middlewares.use((_req, res, next) => {
          res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
          res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
          next();
        });
      },
    },
  ],
  // No HMR client: it logs "[vite] connected." in workers too, and Lifo takes its realm's console
  // output as the running command's stdout.
  server: { hmr: false, ws: false, fs: { allow: [searchForWorkspaceRoot(import.meta.dirname)] } },
  worker: { format: "es" },
  optimizeDeps: {
    // Both find their .wasm and worker scripts next to their modules.
    exclude: ["@wasmer/sdk", "@statewalker/cellb", "@sqlite.org/sqlite-wasm"],
    // Every dependency CellB's browser modules import, listed: CellB is excluded, so the scan
    // never sees them, and one found while a test runs re-optimizes the dependencies. With HMR
    // off nothing reloads, and a worker that already imported the old chunks fails its next
    // import (504 Outdated Optimize Dep) and never answers: the first test to start a CellB
    // project on a cold cache hung (capabilities.spec.ts, "a Durable Object starts its container").
    // test/e2e-dependencies.test.ts fails when one is missing.
    include: [
      ...[
        "assert",
        "buffer",
        "events",
        "path-browserify",
        "util",
        "acorn",
        "capnp-es",
        "pako",
        "readable-stream",
        "@noble/hashes/hmac.js",
        "@noble/hashes/legacy.js",
        "@noble/hashes/sha2.js",
        "@noble/hashes/utils.js",
        "@statewalker/webrun-files-browser",
        "@statewalker/webrun-http-browser/sw",
        "@statewalker/webrun-http-streams",
        "@statewalker/webrun-msgpack",
        "@statewalker/webrun-rpc",
        "@statewalker/webrun-streams",
        "@statewalker/webrun-streams-ws",
        "urlpattern-polyfill/urlpattern",
      ].map((d) => `@statewalker/cellb > ${d}`),
      // imported by the engine RPC, first in a worker
      "@statewalker/webrun-http-browser",
    ],
    entries: [
      "index.html",
      "engine-worker.ts",
      "cellb-worker.ts",
      "capabilities-cellb-worker.ts",
      "capacity-worker.ts",
      "isolated-wasmer-worker.ts",
      "isolated-lifo-worker.ts",
      "isolated-lifo-egress-worker.ts",
    ],
  },
});
