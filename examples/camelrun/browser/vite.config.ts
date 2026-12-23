import { resolve } from "node:path";
import { defineConfig, searchForWorkspaceRoot } from "vite";

const root = resolve(import.meta.dirname, "..");

// The page and worker of the browser test (test/browser). `public/app` is `pnpm run build`'s output.
export default defineConfig({
  root: import.meta.dirname,
  // sqlite-wasm locates its .wasm next to its module, and cellb its isolate worker: neither is
  // pre-bundled. cellb's CommonJS dependencies (Node built-in polyfills) still must be.
  optimizeDeps: {
    exclude: ["@sqlite.org/sqlite-wasm", "@statewalker/cellb"],
    include: [
      "@statewalker/cellb > buffer",
      "@statewalker/cellb > events",
      "@statewalker/cellb > util",
      "@statewalker/cellb > assert",
      "@statewalker/cellb > path-browserify",
      "@statewalker/cellb > readable-stream",
    ],
    entries: ["index.html", "app-worker.ts"],
  },
  worker: { format: "es" },
  server: { strictPort: true, fs: { allow: [searchForWorkspaceRoot(root)] } },
});
