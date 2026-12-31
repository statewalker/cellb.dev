/**
 * workerd's data-directory layout (core/workerd-layout.ts) over an OPFS SyncAccessHandle pool
 * (statewalker/cellb.dev#274): the pool keeps every file under its path name
 * (`/<uniqueKey>/<id>.sqlite`), so a browser's pool holds the same tree as a Node data
 * directory. The facet tree index (`<id>.facets`) is no database: it is written through the
 * pool's VFS itself, as SQLite writes a file (the pool's `importDb` takes databases only).
 */
import type { LayoutFiles } from "../core/workerd-layout.js";

/** What of an OPFS pool's utility object (`installOpfsSAHPoolVfs`) the layout uses. */
export interface PoolFiles {
  getFileNames(): string[];
  exportFile(name: string): Uint8Array;
  importDb(name: string, bytes: Uint8Array): unknown;
  unlink(name: string): boolean;
}

/** The pool's name for a path (its VFS names files by their URL path, as `getPath` does). */
export const poolName = (path: string) =>
  new URL(`/${path.replace(/^\/+/, "")}`, "file://localhost/").pathname;
/** A path of the layout for a pool's file name. */
export const layoutPath = (name: string) => decodeURIComponent(name.replace(/^\/+/, ""));

// biome-ignore lint/suspicious/noExplicitAny: SQLite WASM's capi and wasm are untyped here
type Sqlite3 = { capi: any; wasm: any };

/**
 * Replaces file `name` of VFS `vfsName` with `bytes`, through the VFS's own methods (open with
 * create, truncate, write, sync, close), so that the file is the pool's as SQLite's are.
 */
export function writeVfsFile(sqlite3: Sqlite3, vfsName: string, name: string, bytes: Uint8Array) {
  const { capi, wasm } = sqlite3;
  const pVfs = capi.sqlite3_vfs_find(vfsName);
  if (!pVfs) throw new Error(`no SQLite VFS named ${vfsName}`);
  const vfs = new capi.sqlite3_vfs(pVfs);
  const offset = (n: number) => (wasm.bigIntEnabled ? BigInt(n) : n);
  const scope = wasm.scopedAllocPush();
  try {
    const pFile = wasm.scopedAlloc(vfs.$szOsFile);
    const zName = wasm.scopedAllocCString(name);
    const pOut = wasm.scopedAlloc(8);
    const flags = capi.SQLITE_OPEN_READWRITE | capi.SQLITE_OPEN_CREATE | capi.SQLITE_OPEN_MAIN_DB;
    const open = wasm.functionEntry(vfs.$xOpen);
    let rc = open(pVfs, zName, pFile, flags, pOut);
    if (rc) throw new Error(`${name}: cannot open (SQLite code ${rc})`);
    const file = new capi.sqlite3_file(pFile);
    const io = new capi.sqlite3_io_methods(file.$pMethods);
    try {
      rc = wasm.functionEntry(io.$xTruncate)(pFile, offset(0));
      if (rc) throw new Error(`${name}: cannot truncate (SQLite code ${rc})`);
      if (bytes.byteLength) {
        const pData = wasm.scopedAlloc(bytes.byteLength);
        wasm.heap8u().set(bytes, pData);
        rc = wasm.functionEntry(io.$xWrite)(pFile, pData, bytes.byteLength, offset(0));
        if (rc) throw new Error(`${name}: cannot write (SQLite code ${rc})`);
      }
      rc = wasm.functionEntry(io.$xSync)(pFile, capi.SQLITE_SYNC_NORMAL);
      if (rc) throw new Error(`${name}: cannot sync (SQLite code ${rc})`);
    } finally {
      wasm.functionEntry(io.$xClose)(pFile);
      io.dispose();
      file.dispose();
      vfs.dispose();
    }
  } finally {
    wasm.scopedAllocPop(scope);
  }
}

/** The layout's files in pool `pool` of VFS `vfsName`. */
export function poolLayoutFiles(sqlite3: Sqlite3, vfsName: string, pool: PoolFiles): LayoutFiles {
  const names = () => new Set(pool.getFileNames());
  const read = (path: string) =>
    names().has(poolName(path)) ? pool.exportFile(poolName(path)) : undefined;
  const put = (path: string, bytes: Uint8Array) =>
    writeVfsFile(sqlite3, vfsName, poolName(path), bytes);
  return {
    exists: (path) => names().has(poolName(path)),
    read,
    write(path, at, bytes, create) {
      const old = (create ? undefined : read(path)) ?? new Uint8Array(0);
      const next = new Uint8Array(Math.max(old.byteLength, at + bytes.byteLength));
      next.set(old);
      next.set(bytes, at);
      put(path, next);
    },
    truncate(path, size) {
      put(path, (read(path) ?? new Uint8Array(0)).slice(0, size));
    },
    remove: (path) => void pool.unlink(poolName(path)),
    mkdir() {}, // the pool has names, not directories
    topFiles: () => [...names()].map(layoutPath).filter((p) => p !== "" && !p.includes("/")),
    filesIn: (dir) =>
      [...names()]
        .map(layoutPath)
        .filter((p) => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes("/"))
        .map((p) => p.slice(dir.length + 1)),
    rmdir() {},
    moveDatabase(from, to) {
      const bytes = pool.exportFile(poolName(from));
      // An empty file holds no data (the pool refuses it as a database).
      if (bytes.byteLength) pool.importDb(poolName(to), bytes);
      pool.unlink(poolName(from));
    },
  };
}
