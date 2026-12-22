/**
 * The file names of SQLite WASM's OPFS SAH pool, read without opening the pool: its worker may
 * hold it (each of its files under a sync access handle, which Chromium lets other workers read).
 * A project's browser shards each hold their own pool and read their siblings' this way, to keep
 * the storage format their data holds together (core/storage-format.ts).
 *
 * The pool keeps its files in `.<name>/.opaque/`, each with a header of SQLite WASM's
 * (sqlite3-vfs-opfs-sahpool.c-pp.js, a format it keeps stable for the data's sake): the file's
 * name, NUL-padded to 512 bytes, its open flags (4 bytes, big-endian) and a digest of both
 * (8 bytes). A file with no name is a free slot; one whose digest does not match (its header
 * being written) or whose flags are not a persistent file's is not counted, as the pool itself
 * does not count it.
 */

const HEADER_MAX_PATH_SIZE = 512;
const HEADER_CORPUS_SIZE = 516;
const HEADER_DIGEST_SIZE = 8;
const SQLITE_OPEN_DELETEONCLOSE = 0x8;
/** The pool's FLAG_COMPUTE_DIGEST_V2 (SQLITE_OPEN_MEMORY): the digest is computed. */
const FLAG_COMPUTE_DIGEST_V2 = 0x80;
/** SQLITE_OPEN_MAIN_DB | MAIN_JOURNAL | SUPER_JOURNAL | WAL. */
const PERSISTENT_FILE_TYPES = 0x100 | 0x800 | 0x4000 | 0x80000;

/** The pool's digest of a header's name and flags (its `computeDigest`). */
function digestOf(corpus: Uint8Array, flags: number): [number, number] {
  if (!(flags & FLAG_COMPUTE_DIGEST_V2)) return [0, 0];
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (const v of corpus) {
    h1 = Math.imul(h1 ^ v, 2654435761);
    h2 = Math.imul(h2 ^ v, 104729);
  }
  return [h1 >>> 0, h2 >>> 0];
}

/**
 * The name a pool file's header holds (`HEADER_CORPUS_SIZE + HEADER_DIGEST_SIZE` bytes, or more):
 * undefined for a free slot, a header that does not check, or one too short.
 */
export function sahPoolFileName(header: Uint8Array): string | undefined {
  if (header.byteLength < HEADER_CORPUS_SIZE + HEADER_DIGEST_SIZE) return undefined;
  const corpus = header.subarray(0, HEADER_CORPUS_SIZE);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const flags = view.getUint32(HEADER_MAX_PATH_SIZE);
  if (!corpus[0]) return undefined;
  if (flags & SQLITE_OPEN_DELETEONCLOSE || (flags & PERSISTENT_FILE_TYPES) === 0) return undefined;
  // The digest is written as a Uint32Array: in the platform's byte order.
  const stored = new Uint32Array(
    header.slice(HEADER_CORPUS_SIZE, HEADER_CORPUS_SIZE + HEADER_DIGEST_SIZE).buffer,
  );
  const [h1, h2] = digestOf(corpus, flags);
  if (stored[0] !== h1 || stored[1] !== h2) return undefined;
  const end = corpus.indexOf(0);
  return new TextDecoder().decode(corpus.subarray(0, end < 0 ? HEADER_MAX_PATH_SIZE : end));
}

/**
 * The names pool `name` holds (as its `getFileNames()` gives them), read from its files' headers
 * through the OPFS API; undefined when OPFS or the pool is not there. A file that cannot be read
 * now (being written, or held where the browser lets no one read it) is left out.
 */
export async function opfsPoolFileNames(name: string): Promise<string[] | undefined> {
  const storage = (globalThis as { navigator?: { storage?: StorageManager } }).navigator?.storage;
  if (!storage?.getDirectory) return undefined;
  let opaque: FileSystemDirectoryHandle;
  try {
    const root = await storage.getDirectory();
    opaque = await (await root.getDirectoryHandle(`.${name}`)).getDirectoryHandle(".opaque");
  } catch {
    return undefined;
  }
  const names: string[] = [];
  const entries = (opaque as unknown as { values(): AsyncIterable<FileSystemHandle> }).values();
  for await (const handle of entries) {
    if (handle.kind !== "file") continue;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const file = await (handle as FileSystemFileHandle).getFile();
        const header = new Uint8Array(
          await file.slice(0, HEADER_CORPUS_SIZE + HEADER_DIGEST_SIZE).arrayBuffer(),
        );
        const found = sahPoolFileName(header);
        if (found) names.push(found);
        break;
      } catch {
        // Changed while read (NotReadableError): read it again.
      }
    }
  }
  return names;
}
