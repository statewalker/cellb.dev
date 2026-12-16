// One layer's tree as a tar archive, written by git archive's tar writer (vcs-commands'
// TarArchiveWriter): the tree's entries in tree order, as `git ls-tree -r` lists them, uid and
// gid 0, mtime the layer commit's committer time, so the same tree always gives the same bytes.
// Whiteouts are ordinary files of the tree, already named as OCI names them, so they pass through.

import { type ArchiveEntry, TarArchiveWriter } from "@statewalker/vcs-commands";
import type { History } from "@statewalker/vcs-core";

/** What a layer's tar reads: trees and blobs. */
export type TreeSource = Pick<History, "trees" | "blobs">;

const TREE_MODE = 0o040000;
const LINK_MODE = 0o120000;
const GITLINK_MODE = 0o160000;

/** A whole blob (a symbolic link's target). */
async function readBlob(source: TreeSource, id: string): Promise<Uint8Array> {
  const content = await source.blobs.load(id);
  if (!content) throw new Error(`missing blob ${id}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of content) {
    chunks.push(chunk);
    size += chunk.length;
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/**
 * The tree's entries, depth first in tree order (`git ls-tree -r`): files, symbolic links and
 * gitlinks with their full paths; trees are walked, not listed.
 */
export async function* treeEntries(
  source: TreeSource,
  tree: string,
  prefix = "",
): AsyncGenerator<{ path: string; mode: number; id: string }> {
  const entries = await source.trees.load(tree);
  if (!entries) throw new Error(`missing tree ${tree}`);
  const list: { mode: number; name: string; id: string }[] = [];
  for await (const e of entries) list.push({ mode: Number(e.mode), name: e.name, id: e.id });
  for (const e of list) {
    const path = `${prefix}${e.name}`;
    if (e.mode === TREE_MODE) yield* treeEntries(source, e.id, `${path}/`);
    else yield { path, mode: e.mode, id: e.id };
  }
}

/** Options of {@link writeLayerTar}. */
export interface LayerTarOptions {
  /** The entries' modification time, in seconds (the layer commit's committer time) */
  time: number;
  /** A directory the entries are placed under (`app/`), as `git archive --prefix` does */
  prefix?: string;
}

/**
 * Writes `tree` as a tar archive to `output`, one entry per `git ls-tree -r` entry: regular files
 * (0644 or 0755, as `git archive` with `tar.umask` 022), symbolic links, and gitlinks as empty directories (as `git archive` writes
 * them). File contents are streamed, never held whole.
 */
export async function writeLayerTar(
  source: TreeSource,
  tree: string,
  opts: LayerTarOptions,
  output: (chunk: Uint8Array) => Promise<void>,
): Promise<void> {
  // tar.umask 022: files 0644 and 0755, as images carry them (git archive's default, 002, would
  // make them group-writable)
  const writer = new TarArchiveWriter({
    time: opts.time,
    compressionLevel: -1,
    umask: 0o022,
    output,
  });
  const encoder = new TextEncoder();
  for await (const e of treeEntries(source, tree, opts.prefix ?? "")) {
    let entry: ArchiveEntry;
    if (e.mode === GITLINK_MODE) {
      entry = {
        path: encoder.encode(`${e.path}/`),
        mode: e.mode,
        id: e.id,
        content: new Uint8Array(),
      };
    } else if (e.mode === LINK_MODE) {
      entry = {
        path: encoder.encode(e.path),
        mode: e.mode,
        id: e.id,
        content: await readBlob(source, e.id),
      };
    } else {
      const size = await source.blobs.size(e.id);
      const stream = await source.blobs.load(e.id);
      if (!stream || size < 0) throw new Error(`missing blob ${e.id} (${e.path})`);
      entry = {
        path: encoder.encode(e.path),
        mode: e.mode,
        id: e.id,
        content: new Uint8Array(),
        streamed: true,
        stream,
        size,
      };
    }
    const error = await writer.entry(entry);
    if (error) throw new Error(`${e.path}: ${error}`);
  }
  await writer.finish();
}
