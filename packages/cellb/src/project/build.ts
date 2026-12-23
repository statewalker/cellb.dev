/**
 * `buildProject` (`cellb build`): the build step whose output folder `loadProject` loads, in a
 * browser or on Node. Imports no SQLite: the command stays quiet and light.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { bundleWorkerForBrowser } from "./browser-bundle.js";
import {
  BUILD_FORMAT,
  BUILD_MANIFEST,
  BUILT_ASSETS,
  BUILT_WORKER,
  type BuildManifest,
  builtConfig,
} from "./built-project.js";
import { readAssetDirectory, readWranglerConfig } from "./node-project.js";
import { bundlesNodePolyfills, checkRunnableConfig } from "./wrangler.js";

interface Ignorer {
  add(patterns: string[]): Ignorer;
  ignores(path: string): boolean;
}
// Required: its declarations give `import` a callable or a namespace, depending on the resolution
// (nodenext here, bundler where an app of this workspace typechecks these sources). Version 5, as
// wrangler has: 7 reads `[!a]` otherwise.
const ignore: () => Ignorer = createRequire(import.meta.url)("ignore");

/** The files that say how assets are served: never served, but the folder carries them. */
const ASSET_RULE_FILES = ["/.assetsignore", "/_headers", "/_redirects"];

/**
 * The files of an assets directory to publish: all but those its `.assetsignore` lists, matched
 * with the `ignore` package as `wrangler deploy` does (letter case ignored), which does not upload
 * them. Serving matches as workerd's own router does (bindings/assets.ts), which differs in places.
 */
function publishedAssets<F extends { bytes: Uint8Array }>(files: Map<string, F>): Map<string, F> {
  const rules = files.get("/.assetsignore");
  if (!rules) return files;
  const ignorer = ignore().add(new TextDecoder().decode(rules.bytes).split("\n"));
  return new Map(
    [...files].filter(
      ([path]) => ASSET_RULE_FILES.includes(path) || !ignorer.ignores(path.slice(1)),
    ),
  );
}

export interface BuildProjectOptions {
  /**
   * Lower `await` to generators (default: with nodejs_compat), as `bundleWorkerForBrowser`;
   * `false` for browsers with TC39 AsyncContext only.
   */
  lowerAwait?: boolean;
}

/**
 * `cellb build`: writes the project in `dir` as a folder any static host serves and
 * `loadProject` (browser or Node) loads: `wrangler.json`, `worker.js` (`main` bundled for a
 * browser realm, with nodejs_compat when the flags ask for it), `assets/` and `cellb.json` (the
 * asset paths, and each asset's mtime here, which its ETag hashes as workerd serve's does).
 */
export async function buildProject(
  dir: string,
  outDir: string,
  opts: BuildProjectOptions = {},
): Promise<BuildManifest> {
  dir = resolve(dir);
  outDir = resolve(outDir);
  const config = readWranglerConfig(dir);
  checkRunnableConfig(config);
  // nodejs_compat, or nodejs_als alone (whose node:async_hooks rides on the polyfills).
  const nodeCompat = bundlesNodePolyfills(config);
  const code = config.main
    ? await bundleWorkerForBrowser(resolve(dir, config.main), {
        nodeCompat,
        lowerAwait: opts.lowerAwait,
        rules: config.rules,
        keepNames: config.keep_names,
      })
    : null;
  const assets = config.assets?.directory
    ? publishedAssets(readAssetDirectory(resolve(dir, config.assets.directory)))
    : new Map<string, { bytes: Uint8Array; modified: bigint }>();
  // A fresh folder: files of an earlier build must not linger as assets.
  for (const name of [BUILD_MANIFEST, "wrangler.json", BUILT_WORKER, BUILT_ASSETS])
    rmSync(join(outDir, name), { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "wrangler.json"), `${JSON.stringify(builtConfig(config), null, 2)}\n`);
  if (code !== null) writeFileSync(join(outDir, BUILT_WORKER), code);
  for (const [path, { bytes }] of assets) {
    const out = join(outDir, BUILT_ASSETS, path);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, bytes);
  }
  const paths = [...assets.keys()].sort();
  const manifest: BuildManifest = {
    format: BUILD_FORMAT,
    main: code !== null ? BUILT_WORKER : null,
    assets: paths,
  };
  // Each asset's time here, in the sources, to the ns: what workerd serve's ETag of it hashes,
  // and what the copies' times (a static host's, none over HTTP) are not.
  if (paths.length)
    manifest.modified = Object.fromEntries(
      paths.map((p) => [p, String((assets.get(p) as { modified: bigint }).modified)]),
    );
  // Written last: a folder with a manifest is a complete build.
  writeFileSync(join(outDir, BUILD_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
