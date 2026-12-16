import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { defineConfig, type Plugin, searchForWorkspaceRoot } from "vite";

const dist = resolve(import.meta.dirname, "../dist");

/**
 * The built homeserver, for the host page: `cellb build`'s wrangler.json and worker.js under
 * `/__cellb/app/`, and the ServiceWorker at `/cellb-sw.js` (`pnpm build:browser` writes both).
 */
function builtApp(): Plugin {
  const send = (res: import("node:http").ServerResponse, file: string, type: string) => {
    if (!existsSync(file)) {
      res.statusCode = 404;
      return res.end(`${relative(dist, file)} is missing: run \`pnpm build:browser\``);
    }
    res.setHeader("content-type", type);
    res.setHeader("cache-control", "no-store");
    res.end(readFileSync(file));
  };
  return {
    name: "matrix-built-app",
    configureServer(server) {
      server.middlewares.use("/__cellb/app/", (req, res, next) => {
        const path = new URL(req.url ?? "/", "http://x").pathname;
        if (path === "/wrangler.json")
          return send(res, join(dist, "cellb/wrangler.json"), "application/json");
        if (path === "/worker.js")
          return send(res, join(dist, "cellb/worker.js"), "text/javascript");
        next();
      });
      server.middlewares.use("/cellb-sw.js", (_req, res) =>
        send(res, join(dist, "cellb-sw.js"), "text/javascript"),
      );
    },
  };
}

// The host page, the client page and the shard worker live under /__cellb/; every other path of
// the origin is the homeserver, served by the ServiceWorker from the host tab.
export default defineConfig({
  root: import.meta.dirname,
  base: "/__cellb/",
  plugins: [builtApp()],
  // sqlite-wasm must not be pre-bundled (it locates its .wasm next to its module).
  optimizeDeps: {
    exclude: ["@sqlite.org/sqlite-wasm"],
    entries: ["index.html", "client.html", "host.ts", "client.ts", "shard-worker.ts"],
  },
  worker: { format: "es" },
  server: {
    strictPort: true,
    fs: { allow: [searchForWorkspaceRoot(resolve(import.meta.dirname, ".."))] },
  },
});
