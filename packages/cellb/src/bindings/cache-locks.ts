import type { CacheEntryLock, CacheFile, CacheFileOpener } from "./cache-directory.js";

/**
 * The locks of a cache directory's entries that several runtimes of a browser's origin use at
 * once (its shards and tabs: one cache, as a multithreaded workerd keeps one cache service for
 * its threads, "so concurrent worker threads never race on disk expiry/rename/unlink",
 * server/config.rs `cluster_services`; statewalker/cellb.dev#565): the Web Lock
 * `<scope>:<entry>` of each, held as long as a runtime holds it and let go if its worker ends.
 * Undefined where the origin has no Web Locks.
 */
export function webCacheLocks(scope: string): CacheEntryLock | undefined {
  const locks = (globalThis.navigator as { locks?: LockManager } | undefined)?.locks;
  if (!locks) return undefined;
  return (entry, mode) =>
    new Promise((got, failed) => {
      let release!: () => void;
      const released = new Promise<void>((r) => {
        release = r;
      });
      locks
        .request(`${scope}:${entry}`, { mode }, () => {
          got(release);
          return released;
        })
        .catch(failed);
    });
}

/**
 * The files of a cache directory in OPFS, each opened as the `File` it is when opened: a match
 * reads its head and body from that version alone, and a read of it fails once the file was
 * replaced or removed (never another version's bytes, nor fewer than asked for).
 */
export function opfsCacheOpener(root: FileSystemDirectoryHandle): CacheFileOpener {
  return async (path) => {
    const names = path.split("/").filter((s) => s.length > 0);
    const name = names.pop();
    if (name === undefined) return undefined;
    let file: File;
    try {
      let dir = root;
      for (const n of names) dir = await dir.getDirectoryHandle(n);
      file = await (await dir.getFileHandle(name)).getFile();
    } catch (err) {
      if (isMissing(err)) return undefined;
      throw err;
    }
    return snapshotOf(file, path);
  };
}

const CHUNK = 64 * 1024;

function snapshotOf(file: File, path: string): CacheFile {
  return {
    size: file.size,
    async *read(start, length) {
      const end = start + length;
      if (end > file.size) throw new Error(`Cache: ${path} is shorter than ${end} bytes`);
      for (let at = start; at < end; ) {
        let chunk: ArrayBuffer;
        try {
          chunk = await file.slice(at, Math.min(end, at + CHUNK)).arrayBuffer();
        } catch (err) {
          throw new Error(`Cache: ${path} was replaced or removed while it was read`, {
            cause: err,
          });
        }
        if (chunk.byteLength === 0) throw new Error(`Cache: ${path} was cut short while read`);
        at += chunk.byteLength;
        yield new Uint8Array(chunk);
      }
    },
  };
}

function isMissing(err: unknown): boolean {
  const name = (err as { name?: string } | undefined)?.name;
  return name === "NotFoundError" || name === "TypeMismatchError";
}
