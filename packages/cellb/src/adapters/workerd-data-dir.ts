/**
 * `workerd serve --data-dir <dir>`'s layout (core/workerd-layout.ts) over a Node directory. A
 * database's `-wal` and `-shm` sit beside it while it is open. Node only.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  DataDirLayout,
  DB_SUFFIXES,
  type LayoutFiles,
  moveLegacyDatabases as moveLegacy,
} from "../core/workerd-layout.js";

export {
  ALARM_TABLE,
  FacetTreeIndex,
  isPathComponent,
  openAlarmTable,
  parseCellKey,
  SERVICE_DIRECTORIES,
  serviceDirectoryOf,
} from "../core/workerd-layout.js";
export { legacyCellKey } from "../core/workerd-state.js";

/** The files of directory `root` (paths `/`-separated, relative to it). */
export function nodeLayoutFiles(root: string): LayoutFiles {
  const at = (path: string) => join(root, ...path.split("/"));
  return {
    exists: (path) => existsSync(at(path)),
    read: (path) => (existsSync(at(path)) ? new Uint8Array(readFileSync(at(path))) : undefined),
    write(path, offset, bytes, create) {
      const fd = openSync(at(path), create ? "w" : "r+");
      try {
        writeSync(fd, bytes, 0, bytes.byteLength, offset);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    },
    truncate(path, size) {
      const fd = openSync(at(path), "r+");
      try {
        ftruncateSync(fd, size);
      } finally {
        closeSync(fd);
      }
    },
    remove(path) {
      // A directory at the name of one of an object's files is not the object's (workerd's
      // `removeUnlessDirectory`).
      try {
        if (statSync(at(path), { throwIfNoEntry: false })?.isDirectory()) return;
      } catch {}
      rmSync(at(path), { force: true });
    },
    mkdir: (dir) => mkdirSync(at(dir), { recursive: true }),
    topFiles: () =>
      existsSync(root)
        ? readdirSync(root, { withFileTypes: true })
            .filter((d) => d.isFile())
            .map((d) => d.name)
        : [],
    filesIn: (dir) =>
      existsSync(at(dir))
        ? readdirSync(at(dir), { withFileTypes: true })
            .filter((d) => d.isFile())
            .map((d) => d.name)
        : [],
    rmdir(dir) {
      try {
        rmdirSync(at(dir));
      } catch {} // not empty
    },
    moveDatabase(from, to) {
      for (const s of ["-wal", ""])
        if (existsSync(at(from + s))) renameSync(at(from + s), at(to + s));
    },
  };
}

/**
 * The layout of a Node data directory: as `DataDirLayout`, its paths absolute.
 */
export class WorkerdDataLayout {
  readonly root: string;
  readonly inner: DataDirLayout;
  constructor(root: string) {
    this.root = root;
    this.inner = new DataDirLayout(nodeLayoutFiles(root));
  }
  place(storage: string, uniqueKey: string, dir?: string, o: { cluster?: boolean } = {}) {
    return this.inner.place(storage, uniqueKey, dir, o);
  }
  placeOf(storage: string) {
    return this.inner.placeOf(storage);
  }
  /** The absolute path of a cell's database, or undefined when its namespace is not placed. */
  databasePath(cellKey: string, opts: { create?: boolean } = {}): string | undefined {
    const p = this.inner.databasePath(cellKey, opts);
    return p && join(this.root, p);
  }
  /** As `DataDirLayout.facetDeleter`. */
  facetDeleter(cellKey: string) {
    return this.inner.facetDeleter(cellKey);
  }
  /** The absolute path of a placed namespace's `metadata.sqlite`. */
  metadataPath(storage: string): string | undefined {
    const p = this.inner.metadataPath(storage);
    return p && join(this.root, p);
  }
}

/**
 * The directory (relative to `root`) of a namespace placed in workerd's layout that holds the
 * object `id` (its `<id>.sqlite` or `<id>.facets`), by looking: how a loaded Worker's isolate,
 * which keeps its facets' files in its host's data directory, finds where its host placed them.
 */
export function findObjectDir(root: string, id: string): string | undefined {
  if (!/^[0-9a-f]{64}$/.test(id) || !existsSync(root)) return undefined;
  // A namespace of workerd's cluster is in `do/` (`workerd serve --cluster-addr`).
  for (const base of ["", "do/"]) {
    if (!existsSync(join(root, base))) continue;
    for (const e of readdirSync(join(root, base), { withFileTypes: true }))
      if (
        e.isDirectory() &&
        (existsSync(join(root, base, e.name, `${id}.sqlite`)) ||
          existsSync(join(root, base, e.name, `${id}.facets`)))
      )
        return base + e.name;
  }
  return undefined;
}

/** Moves CellB's earlier flat databases of `storage` into the layout (see core). */
export function moveLegacyDatabases(
  layout: WorkerdDataLayout,
  storage: string,
  former: readonly string[] = [storage],
): string[] {
  return moveLegacy(layout.inner, storage, former);
}

/** Removes a database file and its companions. */
export function removeDatabase(path: string) {
  for (const s of DB_SUFFIXES) rmSync(path + s, { force: true });
}
