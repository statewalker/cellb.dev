import { describe, expect, it } from "vitest";
import { wasmMemoryOpener } from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";

// statewalker/cellb.dev#280: TEXT holding a NUL. SQLite stores the whole string. The browser's
// SQLite WASM (as workerd) and Node 24's node:sqlite read it whole; Node 22's reads only up to
// the NUL, and its API gives no way to read more. docs/gaps.md documents it; if a Node version
// behaves otherwise than expected here, update the doc.

const sqlite = async () =>
  // biome-ignore lint/suspicious/noExplicitAny: the module's init is untyped here
  ((await import("@sqlite.org/sqlite-wasm")).default as any)({ print() {}, printErr() {} });

type Db = { exec(sql: string, params: unknown[]): { rows: unknown[][] } };
function roundTrip(db: Db) {
  db.exec("CREATE TABLE t (x TEXT)", []);
  db.exec("INSERT INTO t VALUES (?)", ["a\u0000b"]);
  return db.exec("SELECT x, hex(x) FROM t", []).rows[0];
}

describe("P83 TEXT with a NUL", () => {
  it("in a browser (SQLite WASM), reads back whole, as on workerd", async () => {
    expect(roundTrip(wasmMemoryOpener(await sqlite())("cell") as Db)).toEqual([
      "a\u0000b",
      "610062",
    ]);
  });

  it("on Node (node:sqlite), is stored whole; Node 22 reads only up to the NUL, 24 all of it", () => {
    const major = Number(process.versions.node.split(".")[0]);
    expect(roundTrip(nodeSqliteOpener()("cell") as Db)).toEqual([
      major >= 24 ? "a\u0000b" : "a",
      "610062",
    ]);
  });
});
