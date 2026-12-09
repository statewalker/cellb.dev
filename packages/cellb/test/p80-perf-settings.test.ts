import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { asyncLocalStorageMode, warnIfAsyncHooks } from "../src/core/async-mode.js";
import { idFromName } from "../src/core/id.js";
import { nodeSqliteOpener } from "../src/node.js";

// The quick performance fixes of statewalker/cellb.dev#290: SQLite's journal set by where a cell
// is kept, prepared statements reused, ids derived once per name, and a warning when
// AsyncLocalStorage runs on Node 22's async_hooks.

const pragma = (db: ReturnType<ReturnType<typeof nodeSqliteOpener>>, name: string) =>
  db.exec(`PRAGMA ${name}`, []).rows[0]?.[0];

describe("P80 performance settings", () => {
  it("a cell kept only in a local file: WAL, one sync per commit (FULL)", () => {
    const db = nodeSqliteOpener(mkdtempSync(join(tmpdir(), "p80-")))("Cell/a");
    expect(pragma(db, "journal_mode")).toBe("wal");
    expect(pragma(db, "synchronous")).toBe(2); // FULL
    db.close();
  });

  it('durability "normal": WAL with NORMAL (a power loss may drop the last commits)', () => {
    const db = nodeSqliteOpener(mkdtempSync(join(tmpdir(), "p80-")), { durability: "normal" })(
      "Cell/a",
    );
    expect(pragma(db, "journal_mode")).toBe("wal");
    expect(pragma(db, "synchronous")).toBe(1); // NORMAL
    db.close();
  });

  it("a page-captured cell kept in a file: WAL with FULL by default, NORMAL on request; a temporary one: OFF", () => {
    // With a log but no ownership (filesApiLtxLog), a kept file is the primary copy: every
    // acknowledged commit must survive a power loss. Fleet nodes ask for "normal".
    const kept = nodeSqliteOpener(mkdtempSync(join(tmpdir(), "p80-")), { pageCapture: true })(
      "Cell/a",
    );
    expect(pragma(kept, "journal_mode")).toBe("wal");
    expect(pragma(kept, "synchronous")).toBe(2);
    kept.close();
    const fleet = nodeSqliteOpener(mkdtempSync(join(tmpdir(), "p80-")), {
      pageCapture: true,
      durability: "normal",
    })("Cell/a");
    expect(pragma(fleet, "synchronous")).toBe(1);
    fleet.close();
    const temporary = nodeSqliteOpener(undefined, { pageCapture: true })("Cell/b");
    expect(pragma(temporary, "synchronous")).toBe(0);
    temporary.close();
  });

  it("a rolled-back schema change does not leave cached statements with its columns", () => {
    const db = nodeSqliteOpener(mkdtempSync(join(tmpdir(), "p80-")))("Cell/a");
    db.exec("CREATE TABLE t (x)", []);
    db.exec("INSERT INTO t VALUES (1)", []);
    for (const [begin, rollback] of [
      ["BEGIN", "ROLLBACK"],
      ["SAVEPOINT s1", "ROLLBACK TO s1"],
    ]) {
      db.exec(begin, []);
      db.exec("ALTER TABLE t ADD COLUMN y DEFAULT 'y'", []);
      expect(db.exec("SELECT * FROM t", []).columnNames).toEqual(["x", "y"]);
      db.exec(rollback, []);
      if (begin.startsWith("SAVEPOINT")) db.exec("RELEASE s1", []);
      const r = db.exec("SELECT * FROM t", []);
      expect(r.columnNames).toEqual(["x"]);
      expect(r.rows).toEqual([[1]]);
    }
    db.close();
  });

  it("restore() keeps the settings, and reused statements see the new database", () => {
    const db = nodeSqliteOpener(mkdtempSync(join(tmpdir(), "p80-")))("Cell/a");
    db.exec("CREATE TABLE t (x)", []);
    db.exec("INSERT INTO t VALUES (1)", []);
    expect(db.exec("SELECT x FROM t", []).rows).toEqual([[1]]);
    const image = db.image?.() as Uint8Array;
    db.exec("INSERT INTO t VALUES (2)", []);
    expect(db.exec("SELECT x FROM t", []).rows).toEqual([[1], [2]]);
    db.restore?.(image);
    expect(db.exec("SELECT x FROM t", []).rows).toEqual([[1]]); // the cached statement is gone
    expect(pragma(db, "journal_mode")).toBe("wal");
    expect(pragma(db, "synchronous")).toBe(2);
    db.close();
  });

  it("a cached statement follows schema changes, and the cache stays bounded", () => {
    const db = nodeSqliteOpener(mkdtempSync(join(tmpdir(), "p80-")))("Cell/a");
    db.exec("CREATE TABLE t (x)", []);
    db.exec("INSERT INTO t VALUES (1)", []);
    expect(db.exec("SELECT * FROM t", []).columnNames).toEqual(["x"]);
    db.exec("ALTER TABLE t ADD COLUMN y DEFAULT 'y'", []);
    const r = db.exec("SELECT * FROM t", []);
    expect(r.columnNames).toEqual(["x", "y"]);
    expect(r.rows).toEqual([[1, "y"]]);
    for (let i = 0; i < 600; i++) expect(db.exec(`SELECT ${i} AS v`, []).rows).toEqual([[i]]);
    db.close();
  });

  it("idFromName answers the same id from its cache", () => {
    const a = idFromName("cells:v1:1:s:C", "alice");
    const b = idFromName("cells:v1:1:s:C", "alice");
    expect(b.toString()).toBe(a.toString());
    expect(b.name).toBe("alice");
    expect(idFromName("cells:v1:1:s:D", "alice").toString()).not.toBe(a.toString());
  });

  it("knows when AsyncLocalStorage runs on async_hooks, and warns once", () => {
    expect(asyncLocalStorageMode({ version: "v22.23.0", execArgv: [], nodeOptions: "" })).toBe(
      "async_hooks",
    );
    expect(
      asyncLocalStorageMode({
        version: "v22.23.0",
        execArgv: ["--experimental-async-context-frame"],
        nodeOptions: "",
      }),
    ).toBe("frame");
    expect(
      asyncLocalStorageMode({
        version: "v22.23.0",
        execArgv: [],
        nodeOptions: "--experimental-async-context-frame",
      }),
    ).toBe("frame");
    expect(asyncLocalStorageMode({ version: "v24.1.0", execArgv: [], nodeOptions: "" })).toBe(
      "frame",
    );
    expect(
      asyncLocalStorageMode({
        version: "v24.1.0",
        execArgv: ["--no-experimental-async-context-frame"],
        nodeOptions: "",
      }),
    ).toBe("async_hooks");
    expect(asyncLocalStorageMode({ version: undefined, execArgv: [], nodeOptions: "" })).toBe(
      "none",
    );

    const warn = vi.fn();
    const at = { version: "v22.23.0", execArgv: [], nodeOptions: "", env: {}, warn };
    warnIfAsyncHooks(at);
    warnIfAsyncHooks(at);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/--experimental-async-context-frame/);
    const quiet = vi.fn();
    warnIfAsyncHooks({ ...at, env: { CELLB_ASYNC_HOOKS_OK: "1" }, warn: quiet, once: new Set() });
    expect(quiet).not.toHaveBeenCalled();
  });

  // A browser tab is not Node, whatever its `process` says: CellB's own node:process for browsers
  // (and unenv's, which bundlers give Workers code) answers `versions.node` "22…". From 0.17.0
  // every tab then warned about Node's async_hooks, and Flue's browser spec (which fails on any
  // warning) failed. Real Node says `release.name === "node"`; the polyfills do not.
  it("does not take a browser's polyfilled process for Node", async () => {
    const { process: browserProcess } = await import("../src/node-compat/process.js");
    const unenvLike = { version: "v22.14.0", versions: { node: "22.14.0" }, release: {}, env: {} };
    for (const polyfill of [browserProcess, unenvLike]) {
      const real = globalThis.process;
      const warn = vi.fn();
      let mode: string;
      try {
        Object.defineProperty(globalThis, "process", { value: polyfill, configurable: true });
        mode = asyncLocalStorageMode();
        warnIfAsyncHooks({ warn, once: new Set() });
      } finally {
        Object.defineProperty(globalThis, "process", { value: real, configurable: true });
      }
      expect(mode, JSON.stringify(polyfill.versions)).toBe("none");
      expect(warn).not.toHaveBeenCalled();
    }
    // This test runs in real Node, which is still recognised.
    expect(asyncLocalStorageMode()).not.toBe("none");
  });
});
