import { describe, expect, it } from "vitest";
import {
  DataDirLayout,
  FACET_INDEX_MAGIC,
  FacetTreeIndex,
  type LayoutFiles,
  moveLegacyDatabases,
} from "../src/core/workerd-layout.js";

// workerd serve's data-directory layout over any store of named files (statewalker/cellb.dev#274):
// the one a Node directory and a browser's OPFS pool both keep. Here, a map of names.
function memoryFiles(): LayoutFiles & { map: Map<string, Uint8Array> } {
  const map = new Map<string, Uint8Array>();
  return {
    map,
    exists: (p) => map.has(p),
    read: (p) => map.get(p),
    write(p, at, bytes, create) {
      const old = (create ? undefined : map.get(p)) ?? new Uint8Array(0);
      const next = new Uint8Array(Math.max(old.byteLength, at + bytes.byteLength));
      next.set(old);
      next.set(bytes, at);
      map.set(p, next);
    },
    truncate: (p, size) => void map.set(p, (map.get(p) ?? new Uint8Array(0)).slice(0, size)),
    remove: (p) => void map.delete(p),
    mkdir() {},
    topFiles: () => [...map.keys()].filter((p) => !p.includes("/")),
    filesIn: (dir) =>
      [...map.keys()].filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1)),
    rmdir() {},
    moveDatabase(from, to) {
      for (const s of ["-wal", ""]) {
        const b = map.get(from + s);
        if (!b) continue;
        map.set(to + s, b);
        map.delete(from + s);
      }
    },
  };
}

const ID = "a".repeat(64);
const db = () => new Uint8Array([1]);

describe("P08k workerd's layout over named files", () => {
  it("places objects, facets and their index as workerd serve does", () => {
    const files = memoryFiles();
    const layout = new DataDirLayout(files);
    layout.place("Parent", "app-Parent");
    expect(layout.databasePath(`Parent/${ID}`)).toBe(`app-Parent/${ID}.sqlite`);
    expect(layout.databasePath(`Parent/${ID}/facets/a/facets/b`)).toBe(`app-Parent/${ID}.2.sqlite`);
    expect(layout.databasePath(`Parent/${ID}/facets/c`)).toBe(`app-Parent/${ID}.3.sqlite`);
    expect(layout.metadataPath("Parent")).toBe("app-Parent/metadata.sqlite");
    const index = files.read(`app-Parent/${ID}.facets`) as Uint8Array;
    expect([...index.subarray(0, 8)]).toEqual([...FACET_INDEX_MAGIC]);
    // [parent u16, length u16, name] per facet, in the order first seen.
    expect([...index.subarray(8)]).toEqual([0, 0, 1, 0, 97, 1, 0, 1, 0, 98, 0, 0, 1, 0, 99]);
  });

  it("a facet deleted: its database and its facets' go, the index keeps their numbers", () => {
    const files = memoryFiles();
    const layout = new DataDirLayout(files);
    layout.place("Parent", "app-Parent");
    for (const k of ["a/facets/b", "c"]) {
      const path = layout.databasePath(`Parent/${ID}/facets/${k}`) as string;
      files.map.set(path, db());
      files.map.set(`${path}-wal`, db());
    }
    files.map.set(`app-Parent/${ID}.1.sqlite`, db());
    const before = files.read(`app-Parent/${ID}.facets`);
    const removed = layout.facetDeleter(`Parent/${ID}/facets/a`)?.();
    expect(removed).toEqual([`app-Parent/${ID}.2.sqlite`, `app-Parent/${ID}.1.sqlite`]);
    expect([...files.map.keys()].sort()).toEqual([
      `app-Parent/${ID}.3.sqlite`,
      `app-Parent/${ID}.3.sqlite-wal`,
      `app-Parent/${ID}.facets`,
    ]);
    expect(files.read(`app-Parent/${ID}.facets`)).toEqual(before);
    // A facet that never ran is numbered as it is deleted (workerd's `getId`).
    layout.facetDeleter(`Parent/${ID}/facets/never`)?.();
    expect(new FacetTreeIndex(files, `app-Parent/${ID}.facets`).find(0, "never")).toBe(4);
    // A facet made again gets its number back.
    expect(layout.databasePath(`Parent/${ID}/facets/a`)).toBe(`app-Parent/${ID}.1.sqlite`);
    // An object with no facet stored has no index: nothing to delete, no index made.
    const other = "b".repeat(64);
    expect(layout.facetDeleter(`Parent/${other}/facets/x`)?.()).toEqual([]);
    expect(files.exists(`app-Parent/${other}.facets`)).toBe(false);
    // A namespace not placed keeps its own names: no deleter.
    expect(layout.facetDeleter(`Other/${ID}/facets/a`)).toBeUndefined();
  });

  it("CellB's earlier flat names move in, roots before facets", () => {
    const files = memoryFiles();
    files.map.set(`Parent_${ID}_facets_a_facets_b.sqlite`, new Uint8Array([2]));
    files.map.set(`Parent_${ID}.sqlite`, new Uint8Array([0]));
    files.map.set(`Parent_${ID}_facets_a.sqlite`, new Uint8Array([1]));
    files.map.set(`Parent_${ID}_facets_a.sqlite-journal`, new Uint8Array([9]));
    const layout = new DataDirLayout(files);
    layout.place("Parent", "app-Parent");
    expect(moveLegacyDatabases(layout, "Parent").sort()).toEqual(
      [`Parent/${ID}`, `Parent/${ID}/facets/a`, `Parent/${ID}/facets/a/facets/b`].sort(),
    );
    expect([...files.map.entries()].map(([p, b]) => [p, b[0]]).sort()).toEqual([
      [`app-Parent/${ID}.1.sqlite`, 1],
      [`app-Parent/${ID}.2.sqlite`, 2],
      [`app-Parent/${ID}.facets`, 0x57],
      [`app-Parent/${ID}.sqlite`, 0],
    ]);
  });
});
