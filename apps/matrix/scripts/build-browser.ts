// `pnpm build:browser`: what the browser installation loads. `cellb build` writes the Worker
// bundled for a browser realm (dist/cellb/worker.js, the .sql schema files inlined as text) and
// its wrangler.json; Vite builds the ServiceWorker (dist/cellb-sw.js).
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { buildProject } from "@statewalker/cellb/node";

const app = join(import.meta.dirname, "..");
await buildProject(app, join(app, "dist/cellb"));
execFileSync(
  process.execPath,
  [join(app, "node_modules/vite/bin/vite.js"), "build", "--config", "browser/vite.sw.config.ts"],
  { cwd: app, stdio: "inherit" },
);
