import type { FilesApi } from "@statewalker/webrun-files";
import { PreconditionFailedError } from "../bucket/object-store.js";
import type { ServicesBucket } from "../ports.js";

/**
 * Moves the objects a `disk` service kept in `files` below `from` (`diskService`, a runtime's
 * own `kv/blobs/`) into the `bucket` service of path `path` in `into` (`<prefix><path>/`), where
 * every runtime over `into` reads them: each written only where its key is free there, then
 * removed from `files`. A move cut short goes on from what is left at the next one, and an object
 * whose key `into` holds with other bytes stays where it was, named in a warning. Returns how
 * many moved.
 */
export async function moveDiskBlobs(
  files: FilesApi,
  from: string,
  into: ServicesBucket,
  path: string,
  log: (message: string) => void = console.warn,
): Promise<number> {
  if (!(await files.exists(from))) return 0;
  const listed: string[] = [];
  for await (const e of files.list(from, { recursive: true }))
    if (e.kind === "file") listed.push(e.path);
  let moved = 0;
  const kept: string[] = [];
  for (const file of listed) {
    const chunks: Uint8Array[] = [];
    for await (const c of files.read(file)) chunks.push(c);
    const body = join(chunks);
    const key = `${into.prefix}${path}/${file.slice(from.length + 1)}`;
    try {
      await into.store.put(key, body, { ifNoneMatch: "*" });
    } catch (e) {
      if (!(e instanceof PreconditionFailedError)) throw e;
      // Written by a move that stopped before it removed the file, else another object.
      const there = await into.store.get(key);
      if (!there || !same(there.body, body)) {
        kept.push(file);
        continue;
      }
    }
    await files.remove(file);
    moved++;
  }
  if (kept.length)
    log(
      `cellb: the object(s) ${kept.map((k) => JSON.stringify(k)).join(", ")} stay where this ` +
        `runtime kept them, unread: the store every runtime over it reads holds other bytes ` +
        `under the same key, which are the ones read`,
    );
  else await files.remove(from);
  return moved;
}

function join(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}
