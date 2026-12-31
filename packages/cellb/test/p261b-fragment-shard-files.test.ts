import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { describe, expect, it } from "vitest";
import { wasmMemoryOpener } from "../src/adapters/wasm-sqlite.js";
import { shardOf } from "../src/core/shard.js";
import { ALARM_TABLE } from "../src/core/workerd-layout.js";
import {
  type MemoryDatabase,
  mergeShardFiles,
  splitShardFiles,
} from "../src/project/fragment-shard-files.js";

// statewalker/cellb.dev#261, #274: a browser fragment host's shards each keep the alarms of the
// objects they own; in workerd's layout, in each namespace's `metadata.sqlite`. An export holds
// one per namespace with every shard's rows, and an import gives each shard its own.

const sqlite3 = await (sqlite3InitModule as any)({ print() {}, printErr() {} });
const open = () => wasmMemoryOpener(sqlite3)("__cellb/mem") as unknown as MemoryDatabase;
const id = (shard: number, n: number) => {
  for (let i = 0; ; i++) {
    const hex = (n * 7919 + i).toString(16).padStart(8, "0") + "a".repeat(56);
    if (shardOf(hex, 2) === shard) return hex;
  }
};
const metadata = (rows: [string, number, string][]) => {
  const db = open();
  db.exec(ALARM_TABLE, []);
  for (const r of rows)
    db.exec("INSERT INTO _cf_ALARM (actor_id, scheduled_time, actor_name) VALUES (?, ?, ?)", r);
  const image = db.image();
  db.close();
  return image;
};
const rowsOf = (bytes: Uint8Array) => {
  const db = open();
  db.restore(bytes);
  const rows = db.exec("SELECT actor_id, actor_name FROM _cf_ALARM ORDER BY actor_id", []).rows;
  db.close();
  return rows;
};
const database = () => {
  const db = open();
  db.exec("CREATE TABLE t (x)", []);
  const image = db.image();
  db.close();
  return image;
};

describe("P261b a fragment's files across browser shards in workerd's layout", () => {
  const a = id(0, 1);
  const b = id(1, 2);
  const c = id(1, 3);
  it("an export merges every shard's metadata.sqlite and keeps the layout's paths", () => {
    const merged = mergeShardFiles(
      [
        [
          ["frag-Fragment/metadata.sqlite", metadata([[a, 1, "a"]])],
          [`frag-Fragment/${a}.sqlite`, database()],
          [`frag-Fragment/${a}.facets`, Uint8Array.of(1, 2)],
        ],
        [
          [
            "frag-Fragment/metadata.sqlite",
            metadata([
              [b, 2, "b"],
              [c, 3, "c"],
            ]),
          ],
          [`frag-Fragment/${b}.sqlite`, database()],
        ],
      ],
      open,
    );
    expect(merged.map(([n]) => n)).toEqual([
      `frag-Fragment/${a}.facets`,
      `frag-Fragment/${a}.sqlite`,
      `frag-Fragment/${b}.sqlite`,
      "frag-Fragment/metadata.sqlite",
    ]);
    const meta = merged.find(([n]) => n.endsWith("metadata.sqlite"))![1];
    expect(rowsOf(meta)).toEqual(
      [
        [a, "a"],
        [b, "b"],
        [c, "c"],
      ].sort((x, y) => (x[0] < y[0] ? -1 : 1)),
    );
  });

  it("an import gives each shard its objects' files and only its own alarms", () => {
    const { files } = splitShardFiles(
      [
        [
          "frag-Fragment/metadata.sqlite",
          metadata([
            [a, 1, "a"],
            [b, 2, "b"],
          ]),
        ],
        [`frag-Fragment/${a}.sqlite`, database()],
        [`frag-Fragment/${b}.facets`, Uint8Array.of(1)],
        ["kv/KVNamespace/metadata.sqlite", metadata([])],
      ],
      2,
      open,
    );
    const names = (s: number) => (files.get(s) ?? []).map(([n]) => n).sort();
    expect(names(0)).toEqual([
      `frag-Fragment/${a}.sqlite`,
      "frag-Fragment/metadata.sqlite",
      "kv/KVNamespace/metadata.sqlite",
    ]);
    expect(names(1)).toEqual([`frag-Fragment/${b}.facets`, "frag-Fragment/metadata.sqlite"]);
    const meta = (s: number) =>
      files.get(s)!.find(([n]) => n === "frag-Fragment/metadata.sqlite")![1];
    expect(rowsOf(meta(0))).toEqual([[a, "a"]]);
    expect(rowsOf(meta(1))).toEqual([[b, "b"]]);
  });
});

it("refuses a single runtime's Workflow instances, which no shard would run (statewalker-root#1220)", () => {
  const id = "a".repeat(64);
  const bytes = new Uint8Array(1);
  expect(() =>
    splitShardFiles([[`workflows/miniflare-workflows-export/${id}.sqlite`, bytes]], 2, open),
  ).toThrow(/cannot take 1 Workflow instance\(s\) .*miniflare-workflows-export/);
  // the shards' own, exported from another tab's
  const own = `notes-miniflare-workflows-export/${id}.sqlite`;
  expect([...splitShardFiles([[own, bytes]], 2, open).files.values()].flat()).toEqual([
    [own, bytes],
  ]);
});
