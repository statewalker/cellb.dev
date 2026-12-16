import { resolve } from "node:path";
import { defineConfig } from "vite";

// The ServiceWorker: one self-contained ES module (dist/cellb-sw.js), served at the origin's root.
export default defineConfig({
  build: {
    outDir: resolve(import.meta.dirname, "../dist"),
    emptyOutDir: false,
    copyPublicDir: false,
    lib: {
      entry: resolve(import.meta.dirname, "sw.ts"),
      formats: ["es"],
      fileName: () => "cellb-sw.js",
    },
    rollupOptions: { output: { codeSplitting: false } },
    minify: false,
  },
});
