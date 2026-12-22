/**
 * Node side of the browser conformance run: bundles a project's `main` for a browser realm
 * (what `celld deploy` uploads) and collects its config and asset files. The bundle reads
 * `cloudflare:workers` and the Workers globals (`Response` with status 101, `WebSocketPair`)
 * from host registries set by the browser runtime — the ~deps idea, done at bundle time.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { WranglerConfig } from "../src/index.ts";
import { bundleWorkerForBrowser } from "../src/project/browser-bundle.ts";
import { readAssetDirectory, readWranglerConfig } from "../src/project/node-project.ts";
import { bundlesNodePolyfills } from "../src/project/wrangler.ts";
import { fixedTimeAssets } from "./asset-times.ts";
import { projectDir } from "./projects.ts";

export interface BrowserProject {
  name: string;
  config: WranglerConfig;
  code: string | null;
  assets: [string, string, string][]; // path, base64, mtime in ns (asset-times.ts)
}

export async function bundleProjectForBrowser(name: string): Promise<BrowserProject> {
  const dir = projectDir(name);
  const config = readWranglerConfig(dir);
  let code: string | null = null;
  const nodeCompat = bundlesNodePolyfills(config);
  if (config.main) code = await bundleWorkerForBrowser(resolve(dir, config.main), { nodeCompat });
  const assets: [string, string, string][] = [];
  if (config.assets?.directory)
    for (const [p, { bytes, modified }] of fixedTimeAssets(dir, config.assets.directory))
      assets.push([p, Buffer.from(bytes).toString("base64"), String(modified)]);
  void readFileSync;
  return { name, config, code, assets };
}

/** All files of a project (sources, config, assets) as [path, base64] — what a site serves. */
export function readProjectFiles(name: string): [string, string][] {
  return [...readAssetDirectory(projectDir(name))].map(([p, { bytes }]) => [
    p,
    Buffer.from(bytes).toString("base64"),
  ]);
}

/** What the in-browser HTTP server needs: config, all files (served as-is), assets. */
export function projectForSite(name: string) {
  const dir = projectDir(name);
  const config = readWranglerConfig(dir);
  // With the fixed mtime, as bundleProjectForBrowser's: ETags are compared exactly.
  const assets: [string, string, string][] = config.assets?.directory
    ? [...fixedTimeAssets(dir, config.assets.directory)].map(([p, { bytes, modified }]) => [
        p,
        Buffer.from(bytes).toString("base64"),
        String(modified),
      ])
    : [];
  return { name, config, files: readProjectFiles(name), assets };
}
