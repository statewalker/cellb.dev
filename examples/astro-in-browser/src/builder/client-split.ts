/**
 * The client side of a build as Vite gives it (statewalker/cellb.dev#404): every island and
 * renderer an entry of its own, with esbuild's code splitting, so what they share (React, the
 * admin's libraries) and what they import lazily goes into chunks. One bundle of everything was
 * 25.6 MiB for EmDash 1.7.1, over Workers' 25 MiB limit for an asset.
 *
 * webrun-bundler's `bundle()` takes one entry and returns one file; the esbuild options it is
 * given are applied last, so the entries, `splitting` and `outdir` go there, and the files
 * esbuild writes are read from its result through a wrapper of the `esbuild` handle.
 */
import { bundle, type Esbuild } from "@statewalker/webrun-bundler";
import type { FilesApi } from "@statewalker/webrun-files";

type BundleOptions = Parameters<typeof bundle>[0];
/** `bundle()`'s options but the ones `bundleClientEntries` sets. */
export type ClientBundleOptions = Partial<
  Omit<BundleOptions, "esbuild" | "files" | "root" | "entry">
>;
type BuildResult = Awaited<ReturnType<Esbuild["build"]>>;

/** Workers' limit for one static asset. */
export const WORKERS_ASSET_LIMIT = 25 * 1024 * 1024;

const OUT = "/.astro-client-out";
const ENTRIES = "/.astro-client-entries";

export interface ClientEntriesResult {
  /** Each entry's module, by name: a URL under `/_astro/`. */
  entryUrls: Map<string, string>;
  /** Every file to serve, entries and chunks, by URL. */
  assets: Map<string, Uint8Array>;
}

export async function bundleClientEntries(o: {
  esbuild: Esbuild;
  files: FilesApi;
  root: string;
  /** Entries by name (a file-name-safe word): their module source, resolved from `root`. */
  entries: [string, string][];
  /** The rest of `bundle()`'s options (packages, modules, define, minify, esbuildOptions…). */
  bundleOptions?: ClientBundleOptions;
  /** Refuse a build with a file larger than this (Workers': `WORKERS_ASSET_LIMIT`). */
  maxAssetBytes?: number;
}): Promise<ClientEntriesResult> {
  if (!o.entries.length) return { entryUrls: new Map(), assets: new Map() };
  const enc = new TextEncoder();
  const paths: string[] = [];
  for (const [name, source] of o.entries) {
    if (!/^[\w-]+$/.test(name)) throw new Error(`client entry name "${name}" is not a word`);
    const path = `${ENTRIES}/${name}.js`;
    await o.files.write(`${o.root}${path}`, [enc.encode(source)]);
    paths.push(path);
  }
  let built: BuildResult | undefined;
  const esbuild: Esbuild = {
    ...o.esbuild,
    build: (async (options: Parameters<Esbuild["build"]>[0]) => {
      built = await o.esbuild.build(options);
      return built;
    }) as Esbuild["build"],
  };
  const extra = o.bundleOptions?.esbuildOptions ?? {};
  await bundle({
    format: "esm",
    ...o.bundleOptions,
    sourcemap: false,
    esbuild,
    files: o.files,
    root: o.root,
    entry: paths[0],
    esbuildOptions: {
      ...extra,
      entryPoints: paths,
      splitting: true,
      outfile: undefined,
      outdir: OUT,
      entryNames: "[name].[hash]",
      chunkNames: "chunk.[hash]",
    },
  });
  const result = built;
  if (!result?.outputFiles || !result.metafile)
    throw new Error("client bundle: esbuild returned no files");

  const urlOf = (path: string) => `/_astro/${path.slice(path.lastIndexOf("/") + 1)}`;
  const assets = new Map<string, Uint8Array>();
  for (const f of result.outputFiles) {
    if (f.path.endsWith(".map")) continue;
    if (o.maxAssetBytes !== undefined && f.contents.length > o.maxAssetBytes)
      throw new Error(
        `client bundle: ${urlOf(f.path)} is ${f.contents.length} bytes, over the ${o.maxAssetBytes}-byte limit`,
      );
    assets.set(urlOf(f.path), f.contents);
  }
  // The metafile names outputs relative to esbuild's working directory ("/"), and each entry's
  // output by the entry point esbuild was given (here, a namespaced id: match by file name).
  const entryUrls = new Map<string, string>();
  for (const [out, meta] of Object.entries(result.metafile.outputs)) {
    const entry = (meta as { entryPoint?: string }).entryPoint;
    if (!entry) continue;
    const name = o.entries.find(([n]) => entry.endsWith(`${ENTRIES}/${n}.js`))?.[0];
    if (name) entryUrls.set(name, urlOf(out));
  }
  for (const [name] of o.entries)
    if (!entryUrls.has(name)) throw new Error(`client bundle: no output for entry "${name}"`);
  return { entryUrls, assets };
}
