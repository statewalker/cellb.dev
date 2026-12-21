/**
 * A fragment's data handed over from the browser fragment host (statewalker/cellb.dev#261), as
 * `FragmentHost.exportData(id, { handOver })` does on Node (#199): once exported for a move, the
 * source must not run the fragment again, so only one host writes its objects
 * (docs/ownership-and-durability.md). The marker is a file in the origin's OPFS,
 * `.cellb-fragment-handovers/<id>`, holding the `HandOver` record as JSON: every tab, and every
 * shard worker that starts later, reads the same one. `reactivate(id)` or
 * `remove(id, { withData: true })` deletes it.
 *
 * Also here: which shard's pool an exported cell database goes back to on import.
 */
import { shardOf } from "../core/shard.js";
import { writeText } from "./browser-fragment-removals.js";
import type { HandOver } from "./cell-files.js";

/** The OPFS directory of the hand-over markers. */
export const HANDOVERS_DIR = ".cellb-fragment-handovers";

type Dir = FileSystemDirectoryHandle;

async function markers(create: boolean): Promise<Dir | undefined> {
  const root = await navigator.storage.getDirectory();
  try {
    return await root.getDirectoryHandle(HANDOVERS_DIR, { create });
  } catch {
    return undefined; // none yet
  }
}

/** Marks fragment `id` as handed over. Returns the record written. */
export async function markHandOver(id: string, handOver: true | HandOver): Promise<HandOver> {
  const record: HandOver = handOver === true ? { at: new Date().toISOString() } : handOver;
  const dir = (await markers(true)) as Dir;
  await writeText(await dir.getFileHandle(id, { create: true }), JSON.stringify(record));
  return record;
}

/** Fragment `id`'s hand-over, or undefined when it has none. */
export async function handOverOf(id: string): Promise<HandOver | undefined> {
  const dir = await markers(false);
  if (!dir) return undefined;
  try {
    const text = await (await (await dir.getFileHandle(id)).getFile()).text();
    return JSON.parse(text) as HandOver;
  } catch {
    return undefined;
  }
}

/** Deletes fragment `id`'s hand-over marker, if any. Returns whether there was one. */
export async function clearHandOver(id: string): Promise<boolean> {
  const dir = await markers(false);
  if (!dir) return false;
  return dir.removeEntry(id).then(
    () => true,
    () => false,
  );
}

/** The error a handed-over fragment is refused with. */
export const handedOverError = (id: string, h: HandOver) =>
  new Error(
    `"${id}" was handed over${h.to ? ` to ${h.to}` : ""} at ${h.at}: reactivate it, or remove it with its data, before it runs here again`,
  );

/**
 * The shard whose pool holds an exported cell database, by its file name: an object's
 * (`<Class>_<64 hex id>….sqlite`) is in `shardOf(id)`'s; the runtime's own of shard N
 * (`__cellb_s<N>_….sqlite`, as `ownDatabasesScope` names them) in N's; anything else in shard 0's.
 */
export function shardOfCellFile(name: string, shards: number): number {
  const own = /^__cellb_s(\d+)_/.exec(name);
  if (own) {
    const n = Number(own[1]);
    return n < shards ? n : 0;
  }
  // `<storage>_<id>…` (celld's names) or `<uniqueKey>/<id>.…` (workerd's layout).
  const id = /(?:^|[_/])([0-9a-f]{64})(?=[_.])/.exec(name);
  return id ? shardOf(id[1], shards) : 0;
}
