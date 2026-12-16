// An app image as an OCI image layout on a FilesApi (ADR app-images-as-git-layers, section 3):
// `oci-layout`, `index.json` and `blobs/sha256/`, for runtimes that need a real image (Docker,
// Cloudflare Containers). Each layer's tree becomes one gzip tar (layer-tar.ts); the config maps
// `entrypoint`, `cmd`, `env` and `workdir` onto OCI's Entrypoint, Cmd, Env and WorkingDir. The
// layout is derived data: it can be deleted and exported again from the git objects at any time.
// Web APIs only: CompressionStream for gzip, vcs-utils' streaming SHA-256 for digests (no layer
// is ever held whole in memory).

import {
  DEFAULT_MOUNT_PATH,
  type ImageConfig,
  type ImageHistory,
  readImage,
} from "@statewalker/vcs-images";
import { bytesToHex, createSha256 } from "@statewalker/vcs-utils";
import type { FilesApi } from "@statewalker/webrun-files";
import { type TreeSource, writeLayerTar } from "./layer-tar.ts";

export const OCI_LAYOUT_VERSION = "1.0.0";
export const MEDIA_TYPE_INDEX = "application/vnd.oci.image.index.v1+json";
export const MEDIA_TYPE_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
export const MEDIA_TYPE_CONFIG = "application/vnd.oci.image.config.v1+json";
export const MEDIA_TYPE_LAYER_GZIP = "application/vnd.oci.image.layer.v1.tar+gzip";
/** The annotation naming a manifest in `index.json` (the tag) */
export const ANNOTATION_REF_NAME = "org.opencontainers.image.ref.name";
/** The annotation carrying the image commit a manifest was exported from */
export const ANNOTATION_REVISION = "org.opencontainers.image.revision";

/** An OCI content descriptor. */
export interface OciDescriptor {
  mediaType: string;
  digest: string;
  size: number;
  annotations?: Record<string, string>;
}

/** One layer to export: its tree and the time its entries carry. */
export interface OciLayerInput {
  tree: string;
  /** Seconds since the epoch: the layer commit's committer time */
  time: number;
}

/** What {@link exportOciImage} exports. */
export interface OciImageInput {
  /** Bottom-up */
  layers: OciLayerInput[];
  config: ImageConfig;
  /** Seconds since the epoch: the image's `created` (the image commit's committer time) */
  created: number;
  /** The image commit, recorded as the manifest's `org.opencontainers.image.revision` */
  revision?: string;
}

/** Options of {@link exportOciImage}. */
export interface OciExportOptions {
  /** The manifest's name in `index.json` (a tag, `org.opencontainers.image.ref.name`) */
  ref?: string;
  /** The platform the config names (default linux/amd64) */
  platform?: { os: string; architecture: string; variant?: string };
}

/** What an export wrote. */
export interface OciExport {
  manifest: OciDescriptor;
  config: OciDescriptor;
  layers: OciDescriptor[];
  /** Each layer's uncompressed digest (the config's `rootfs.diff_ids`) */
  diffIds: string[];
}

const encoder = new TextEncoder();
const blobPath = (digest: string) => `/blobs/sha256/${digest.slice("sha256:".length)}`;

async function* chunksOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** A hashing pass-through: counts and digests what flows through it. */
function tap() {
  const hash = createSha256();
  let size = 0;
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      hash.update(chunk);
      size += chunk.length;
      controller.enqueue(chunk);
    },
  });
  return { stream, result: () => ({ digest: `sha256:${bytesToHex(hash.digest())}`, size }) };
}

/**
 * Writes the bytes `produce` sends as a blob of the layout, gzip-compressed when `gzip`, under
 * its digest. Returns its descriptor fields and, compressed, the digest of what went in.
 */
async function writeBlob(
  layout: FilesApi,
  produce: (output: (chunk: Uint8Array) => Promise<void>) => Promise<void>,
  gzip: boolean,
): Promise<{ digest: string; size: number; diffId: string }> {
  const input = new TransformStream<Uint8Array, Uint8Array>();
  const raw = tap();
  const stored = tap();
  let readable = input.readable.pipeThrough(raw.stream);
  if (gzip)
    readable = readable.pipeThrough(
      new CompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>,
    );
  readable = readable.pipeThrough(stored.stream);
  const tmp = `/blobs/sha256/.tmp-${crypto.randomUUID()}`;
  const writing = layout.write(tmp, chunksOf(readable));
  const writer = input.writable.getWriter();
  try {
    await produce(async (chunk) => {
      await writer.ready;
      // a copy: the producer may reuse its buffer
      await writer.write(chunk.slice());
    });
    await writer.close();
  } catch (e) {
    await writer.abort(e).catch(() => {});
    await writing.catch(() => {});
    await layout.remove(tmp).catch(() => {});
    throw e;
  }
  await writing;
  const { digest, size } = stored.result();
  const target = blobPath(digest);
  // content-addressed: a blob already there has these very bytes
  if (await layout.exists(target)) await layout.remove(tmp);
  else await layout.move(tmp, target);
  return { digest, size, diffId: raw.result().digest };
}

async function writeJsonBlob(layout: FilesApi, value: unknown) {
  const bytes = encoder.encode(JSON.stringify(value));
  return writeBlob(layout, (out) => out(bytes), false);
}

async function readJson<T>(layout: FilesApi, path: string): Promise<T | undefined> {
  if (!(await layout.exists(path))) return undefined;
  const chunks: Uint8Array[] = [];
  for await (const c of layout.read(path)) chunks.push(c);
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

/** `mountPath` as the tar entries' prefix: `/app` → `app/`, `/` → none. */
export function layerPrefix(mountPath = DEFAULT_MOUNT_PATH): string {
  const parts = mountPath.split("/").filter(Boolean);
  if (parts.some((p) => p === "." || p === ".."))
    throw new Error(`mountPath ${mountPath}: no "." or ".." segments`);
  return parts.length ? `${parts.join("/")}/` : "";
}

/** `<iso date>` of a time in seconds. */
const isoTime = (seconds: number) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");

/**
 * Exports an image to the OCI image layout `layout` (a FilesApi; its root is the layout's
 * directory), adding it to `index.json` (a manifest already named `opts.ref` there is replaced).
 * The image's files are placed under its `mountPath` (default `/app`), as cellb mounts them, so
 * the manifest's entrypoint names the same paths under Docker. The export is reproducible: the
 * same image always gives the same digests (with one gzip implementation; the layers' diff_ids,
 * of the uncompressed tars, never vary).
 */
export async function exportOciImage(
  source: TreeSource,
  image: OciImageInput,
  layout: FilesApi,
  opts: OciExportOptions = {},
): Promise<OciExport> {
  const prefix = layerPrefix(image.config.mountPath);
  const layers: OciDescriptor[] = [];
  const diffIds: string[] = [];
  for (const layer of image.layers) {
    const blob = await writeBlob(
      layout,
      (out) => writeLayerTar(source, layer.tree, { time: layer.time, prefix }, out),
      true,
    );
    layers.push({ mediaType: MEDIA_TYPE_LAYER_GZIP, digest: blob.digest, size: blob.size });
    diffIds.push(blob.diffId);
  }
  const { entrypoint, cmd, env, workdir } = image.config;
  const platform = opts.platform ?? { os: "linux", architecture: "amd64" };
  const containerConfig: Record<string, unknown> = {};
  if (entrypoint?.length) containerConfig.Entrypoint = entrypoint;
  if (cmd?.length) containerConfig.Cmd = cmd;
  if (env && Object.keys(env).length)
    containerConfig.Env = Object.entries(env).map(([k, v]) => `${k}=${v}`);
  if (workdir) containerConfig.WorkingDir = workdir;
  const config = await writeJsonBlob(layout, {
    created: isoTime(image.created),
    architecture: platform.architecture,
    os: platform.os,
    ...(platform.variant ? { variant: platform.variant } : {}),
    config: containerConfig,
    rootfs: { type: "layers", diff_ids: diffIds },
  });
  const configDescriptor = {
    mediaType: MEDIA_TYPE_CONFIG,
    digest: config.digest,
    size: config.size,
  };
  const manifestBlob = await writeJsonBlob(layout, {
    schemaVersion: 2,
    mediaType: MEDIA_TYPE_MANIFEST,
    config: configDescriptor,
    layers,
    ...(image.revision ? { annotations: { [ANNOTATION_REVISION]: image.revision } } : {}),
  });
  const manifest: OciDescriptor = {
    mediaType: MEDIA_TYPE_MANIFEST,
    digest: manifestBlob.digest,
    size: manifestBlob.size,
    ...(opts.ref ? { annotations: { [ANNOTATION_REF_NAME]: opts.ref } } : {}),
  };
  const index = (await readJson<{ manifests?: OciDescriptor[] }>(layout, "/index.json")) ?? {};
  const kept = (index.manifests ?? []).filter((m) =>
    opts.ref ? m.annotations?.[ANNOTATION_REF_NAME] !== opts.ref : m.digest !== manifest.digest,
  );
  await layout.write("/oci-layout", [
    encoder.encode(JSON.stringify({ imageLayoutVersion: OCI_LAYOUT_VERSION })),
  ]);
  await layout.write("/index.json", [
    encoder.encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: MEDIA_TYPE_INDEX,
        manifests: [...kept, manifest],
      }),
    ),
  ]);
  return { manifest, config: configDescriptor, layers, diffIds };
}

/**
 * Exports image commit `id` of `history` (vcs-images): the image is checked first (`readImage`:
 * its parents are the manifest's layers, each layer's tree as recorded), each layer carries its
 * commit's committer time, `created` is the image commit's, and the manifest records the image
 * commit as `org.opencontainers.image.revision`.
 */
export async function exportImageOci(
  history: ImageHistory,
  id: string,
  layout: FilesApi,
  opts: OciExportOptions = {},
): Promise<OciExport> {
  const image = await readImage(history, id);
  const committed = async (commit: string) => {
    const c = await history.commits.load(commit);
    if (!c) throw new Error(`missing commit ${commit}`);
    return c.committer.timestamp;
  };
  const layers: OciLayerInput[] = [];
  for (const layer of image.manifest.layers)
    layers.push({ tree: layer.tree, time: await committed(layer.commit) });
  return exportOciImage(
    history,
    {
      layers,
      config: { ...image.manifest.config, mountPath: image.mountPath },
      created: await committed(image.commit),
      revision: image.commit,
    },
    layout,
    opts,
  );
}
