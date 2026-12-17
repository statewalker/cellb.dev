/**
 * Write coalescing for an SQLite WASM VFS (statewalker/cellb.dev#483): adjacent writes to one
 * file, one right after another, reach the file as one write.
 *
 * Why: SQLite writes a journal record as three writes (the page number, the page, a checksum)
 * and a commit's pages one by one, in page order. On OPFS each write is one call of a
 * synchronous access handle, and a call costs about the same whatever its size: next to nothing
 * in a browser profile on disk, but 0.4–1 ms in a private window or a test browser's fresh
 * context, where OPFS is in memory and every call is a round trip to the browser process. There
 * a cell's commits spent most of their time in those calls.
 *
 * How: the VFS's xOpen gives each file it opens a copy of the file's io methods whose xWrite
 * keeps the bytes (SQLite may reuse its buffer) while each next write continues the last one on
 * the same file, up to `MAX_PENDING`. Any other call to the VFS or to one of its files (a read,
 * a sync, a truncate, its size, a lock, a file control, an open, a delete, a close) first writes
 * what is kept, and so does a microtask once the calling code yields: writes reach the files in
 * the order SQLite made them, before anything reads them or syncs them, and before control
 * returns to the event loop. A kept write that fails fails every later call on its file until it
 * closes. No new VFS
 * is registered; the page hook (wasm-page-hook.ts), installed on a database later, still sees
 * every write SQLite makes.
 */

/** The io methods that read or order the file's data: each writes what is kept first. */
const FILE_CALLS: Record<string, string> = {
  xClose: "i(p)",
  xRead: "i(ppij)",
  xTruncate: "i(pj)",
  xSync: "i(pi)",
  xFileSize: "i(pp)",
  xLock: "i(pi)",
  xUnlock: "i(pi)",
  xCheckReservedLock: "i(pp)",
  xFileControl: "i(pip)",
};
/** The VFS's own calls that see its files. */
const VFS_CALLS: Record<string, string> = { xDelete: "i(ppi)", xAccess: "i(ppip)" };

/** The most bytes kept for one write. */
export const MAX_PENDING = 1 << 20;

// biome-ignore lint/suspicious/noExplicitAny: SQLite WASM's capi and wasm are untyped here
type Sqlite3 = { capi: any; wasm: any };
type Call = (...args: unknown[]) => number;

const installed = new WeakMap<object, Map<string, () => number>>();

/**
 * Coalesces the writes of VFS `vfsName` of `sqlite3`, once per VFS. Returns what writes the kept
 * bytes now (its SQLite result code), or undefined when there is no such VFS.
 */
export function coalesceWrites(sqlite3: Sqlite3, vfsName: string): (() => number) | undefined {
  let byName = installed.get(sqlite3);
  const known = byName?.get(vfsName);
  if (known) return known;
  const { capi, wasm } = sqlite3;
  const pVfs = capi.sqlite3_vfs_find(vfsName);
  if (!pVfs) return undefined;
  const vfs = new capi.sqlite3_vfs(pVfs);

  let pending: { pFile: number; at: number; chunks: Uint8Array[]; length: number } | undefined;
  /**
   * The files whose kept write failed, with its code: every later call on such a file answers it,
   * until the file closes. SQLite ignores what some calls answer (a size hint, an unlock), so a
   * code answered once could be lost; and each file keeps its own.
   */
  const failed = new Map<number, number>();
  const NOMEM: number = capi.SQLITE_IOERR_NOMEM ?? 3082;
  let scheduled = false;
  let write: Call | undefined;
  const offset = (n: number) => (wasm.bigIntEnabled ? BigInt(n) : n);

  /** Writes what is kept; answers its code. Never throws: SQLite's C frames are below it. */
  const flush = (): number => {
    const p = pending;
    if (!p || !write) return 0;
    pending = undefined;
    let rc: number;
    let ptr = 0;
    try {
      ptr = wasm.alloc(p.length);
      const heap = wasm.heap8u();
      let at = ptr;
      for (const chunk of p.chunks) {
        heap.set(chunk, at);
        at += chunk.byteLength;
      }
      rc = write(p.pFile, ptr, p.length, offset(p.at));
    } catch {
      rc = NOMEM; // the heap could not grow for the kept bytes
    } finally {
      if (ptr) wasm.dealloc(ptr);
    }
    if (rc !== 0) failed.set(p.pFile, rc);
    return rc;
  };
  /** Writes what is kept; answers the code of a kept write of `pFile` that failed, if any. */
  const settle = (pFile: number): number => {
    flush();
    return failed.get(pFile) ?? 0;
  };

  // The io methods of the VFS's files, made from the first file it opens.
  let original = 0;
  // biome-ignore lint/suspicious/noExplicitAny: an sqlite3_io_methods struct
  let methods: any;
  const coalescing = (pMethods: number): number => {
    if (methods) return pMethods === original ? methods.pointer : 0;
    original = pMethods;
    const orig = new capi.sqlite3_io_methods(pMethods);
    methods = new capi.sqlite3_io_methods();
    for (const m of Object.keys(capi.sqlite3_io_methods.structInfo.members))
      methods[`$${m}`] = orig[`$${m}`];
    write = wasm.functionEntry(orig.$xWrite) as Call;
    methods.$xWrite = wasm.installFunction(
      "i(ppij)",
      (pFile: number, pBuf: number, n: number, iOfst: bigint | number) => {
        const at = Number(iOfst);
        const p = pending;
        if (
          p &&
          p.pFile === pFile &&
          p.at + p.length === at &&
          p.length + n <= MAX_PENDING &&
          !failed.has(pFile)
        ) {
          p.chunks.push(wasm.heap8u().slice(pBuf, pBuf + n));
          p.length += n;
          return 0;
        }
        const rc = settle(pFile);
        if (rc !== 0) return rc;
        pending = { pFile, at, chunks: [wasm.heap8u().slice(pBuf, pBuf + n)], length: n };
        if (!scheduled) {
          scheduled = true;
          queueMicrotask(() => {
            scheduled = false;
            const code = flush();
            if (code !== 0)
              console.error(`cellb: a write to ${vfsName} failed (SQLite code ${code})`);
          });
        }
        return 0;
      },
    );
    for (const [m, signature] of Object.entries(FILE_CALLS)) {
      const ptr = orig[`$${m}`];
      if (!ptr) continue;
      const call = wasm.functionEntry(ptr) as Call;
      methods[`$${m}`] = wasm.installFunction(signature, (pFile: number, ...rest: unknown[]) => {
        const rc = settle(pFile);
        // A file closes whatever its last write met, and says what that was.
        if (m === "xClose") {
          const closed = call(pFile);
          failed.delete(pFile);
          return closed || rc;
        }
        return rc !== 0 ? rc : call(pFile, ...rest);
      });
    }
    return methods.pointer;
  };

  const open = wasm.functionEntry(vfs.$xOpen) as Call;
  vfs.$xOpen = wasm.installFunction(
    "i(pppip)",
    (p: number, zName: number, pFile: number, flags: number, pOutFlags: number) => {
      flush();
      const rc = open(p, zName, pFile, flags, pOutFlags);
      if (rc === 0) {
        const file = new capi.sqlite3_file(pFile);
        const mine = file.$pMethods ? coalescing(file.$pMethods) : 0;
        if (mine) file.$pMethods = mine;
      }
      return rc;
    },
  );
  for (const [m, signature] of Object.entries(VFS_CALLS)) {
    const ptr = vfs[`$${m}`];
    if (!ptr) continue;
    const call = wasm.functionEntry(ptr) as Call;
    vfs[`$${m}`] = wasm.installFunction(signature, (...args: unknown[]) => {
      flush();
      return call(...args);
    });
  }

  if (!byName) {
    byName = new Map();
    installed.set(sqlite3, byName);
  }
  byName.set(vfsName, flush);
  return flush;
}
