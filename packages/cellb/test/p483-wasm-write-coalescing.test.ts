// Write coalescing for SQLite WASM's VFSs (statewalker/cellb.dev#483): a call to an OPFS access
// handle costs 0.4–1 ms in a test browser's fresh context whatever its size, and SQLite writes a
// commit's pages one by one. Checked here on SQLite's memdb VFS, between two counting layers:
// what SQLite writes (above) and what reaches the file (below).
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { describe, expect, it } from "vitest";
import { coalesceWrites, MAX_PENDING } from "../src/adapters/wasm-write-coalescing.js";

// biome-ignore lint/suspicious/noExplicitAny: SQLite WASM's API is untyped here
type Sqlite3 = any;
const init = async (): Promise<Sqlite3> =>
  (sqlite3InitModule as unknown as (o: object) => Promise<Sqlite3>)({ print() {}, printErr() {} });

/**
 * Counts the writes to the files the VFS opens from now on, by wrapping its xOpen; while
 * `failing` names a file, a write to it fails as a disk error would.
 */
function countWrites(sqlite3: Sqlite3, vfsName: string, failing?: { files: Set<number> }) {
  const { capi, wasm } = sqlite3;
  const vfs = new capi.sqlite3_vfs(capi.sqlite3_vfs_find(vfsName));
  const seen = { calls: 0, bytes: 0, sizes: [] as number[] };
  let original = 0;
  let mine = 0;
  const open = wasm.functionEntry(vfs.$xOpen);
  vfs.$xOpen = wasm.installFunction("i(pppip)", (...a: number[]) => {
    const rc = open(...a);
    const file = new capi.sqlite3_file(a[2]);
    if (rc !== 0 || !file.$pMethods) return rc;
    if (!mine) {
      original = file.$pMethods;
      const orig = new capi.sqlite3_io_methods(original);
      const copy = new capi.sqlite3_io_methods();
      for (const m of Object.keys(capi.sqlite3_io_methods.structInfo.members))
        copy[`$${m}`] = orig[`$${m}`];
      const write = wasm.functionEntry(orig.$xWrite);
      copy.$xWrite = wasm.installFunction(
        "i(ppij)",
        (f: number, p: number, n: number, o: bigint) => {
          seen.calls++;
          seen.bytes += n;
          seen.sizes.push(n);
          if (failing?.files.has(f)) return capi.SQLITE_IOERR_WRITE;
          return write(f, p, n, o);
        },
      );
      mine = copy.pointer;
    }
    if (file.$pMethods === original) file.$pMethods = mine;
    return rc;
  });
  return seen;
}

const yieldToLoop = () => new Promise((r) => setTimeout(r, 0));
const row = (i: number) => `${i}:${"x".repeat(900)}`;

async function workload(sqlite3: Sqlite3, name: string) {
  const db = new sqlite3.oo1.DB(`file:/${name}?vfs=memdb`, "c");
  db.exec("PRAGMA page_size=4096; CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)");
  db.exec("BEGIN");
  for (let i = 0; i < 300; i++) db.exec({ sql: "INSERT INTO t VALUES(?, ?)", bind: [i, row(i)] });
  db.exec("COMMIT");
  return db;
}

describe("coalesced writes of an SQLite WASM VFS (#483)", () => {
  it("reach the file as fewer, larger writes, the same bytes in the same places", async () => {
    const plain = await init();
    const plainBelow = countWrites(plain, "memdb");
    const plainDb = await workload(plain, "plain.db");

    const sqlite3 = await init();
    const below = countWrites(sqlite3, "memdb");
    expect(coalesceWrites(sqlite3, "memdb")).toBeTypeOf("function");
    const above = countWrites(sqlite3, "memdb");
    const db = await workload(sqlite3, "coalesced.db");
    await yieldToLoop();

    // SQLite made the same writes; fewer reached the file, all of their bytes.
    expect(above.calls).toBe(plainBelow.calls);
    expect(above.bytes).toBe(plainBelow.bytes);
    expect(below.bytes).toBe(above.bytes);
    expect(below.calls).toBeLessThan(above.calls / 4);
    expect(Math.max(...below.sizes)).toBeLessThanOrEqual(MAX_PENDING);
    // The same database.
    const image = (d: Sqlite3, s: Sqlite3) => s.capi.sqlite3_js_db_export(d.pointer);
    expect(image(db, sqlite3)).toEqual(image(plainDb, plain));
    expect(db.selectValue("PRAGMA integrity_check")).toBe("ok");
    db.close();
    plainDb.close();
  });

  it("reads what was written before the code yields, and rolls back as before", async () => {
    const sqlite3 = await init();
    coalesceWrites(sqlite3, "memdb");
    const db = await workload(sqlite3, "reads.db");
    // No yield since the commit: the pages SQLite reads back come from the file.
    db.exec("PRAGMA cache_size=0; PRAGMA shrink_memory");
    expect(db.selectValue("SELECT count(*) FROM t")).toBe(300);
    expect(db.selectValue("SELECT v FROM t WHERE id = 299")).toBe(row(299));
    db.exec("BEGIN; DELETE FROM t WHERE id < 200; ROLLBACK");
    expect(db.selectValue("SELECT count(*) FROM t")).toBe(300);
    expect(db.selectValue("PRAGMA integrity_check")).toBe("ok");
    db.close();
  });

  it("fails every later call on a file whose kept write failed, until it closes; other files go on", async () => {
    const sqlite3 = await init();
    const failing = { files: new Set<number>() };
    countWrites(sqlite3, "memdb", failing);
    coalesceWrites(sqlite3, "memdb");
    const a = await workload(sqlite3, "a.db");
    const b = await workload(sqlite3, "b.db");
    const { capi, wasm } = sqlite3;
    const stack = wasm.pstack.pointer;
    let fileOfA: number;
    try {
      const pp = wasm.pstack.allocPtr();
      capi.sqlite3_file_control(a.pointer, "main", capi.SQLITE_FCNTL_FILE_POINTER, pp);
      fileOfA = wasm.peekPtr(pp);
    } finally {
      wasm.pstack.restore(stack);
    }
    failing.files.add(fileOfA);
    expect(() => {
      a.exec("BEGIN");
      for (let i = 300; i < 400; i++)
        a.exec({ sql: "INSERT INTO t VALUES(?, ?)", bind: [i, row(i)] });
      a.exec("COMMIT");
    }).toThrow(/I\/O|IOERR|disk/i);
    // The disk is fine again, but the file's lost write is not forgotten.
    failing.files.clear();
    expect(() =>
      a.exec("PRAGMA cache_size=0; PRAGMA shrink_memory; SELECT count(*) FROM t"),
    ).toThrow();
    // Another database of the pool goes on.
    b.exec({ sql: "INSERT INTO t VALUES(?, ?)", bind: [1000, row(1000)] });
    expect(b.selectValue("SELECT count(*) FROM t")).toBe(301);
    a.close();
    b.close();
  });

  it("answers an I/O error, not an exception, when the heap cannot hold the kept bytes", async () => {
    const sqlite3 = await init();
    coalesceWrites(sqlite3, "memdb");
    const db = new sqlite3.oo1.DB("file:/nomem.db?vfs=memdb", "c");
    db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)");
    const alloc = sqlite3.wasm.alloc;
    let armed = false;
    sqlite3.wasm.alloc = (n: number) => {
      if (armed && n >= 4096) throw new Error("WasmAllocError: the heap cannot grow");
      return alloc(n);
    };
    try {
      db.exec("BEGIN");
      for (let i = 0; i < 50; i++)
        db.exec({ sql: "INSERT INTO t VALUES(?, ?)", bind: [i, row(i)] });
      armed = true;
      let error: unknown;
      try {
        db.exec("COMMIT");
      } catch (e) {
        error = e;
      }
      // SQLite's own error for the commit (SQLITE_IOERR_NOMEM reads as SQLITE_NOMEM), not the allocator's.
      expect(String(error)).toMatch(/^SQLite3Error: SQLITE_(NOMEM|IOERR)/);
      expect(String(error)).not.toMatch(/WasmAllocError/);
    } finally {
      sqlite3.wasm.alloc = alloc;
    }
    db.close();
  });

  it("is installed once per VFS, and not where there is no such VFS", async () => {
    const sqlite3 = await init();
    const flush = coalesceWrites(sqlite3, "memdb");
    expect(coalesceWrites(sqlite3, "memdb")).toBe(flush);
    expect(coalesceWrites(sqlite3, "no-such-vfs")).toBeUndefined();
  });
});
