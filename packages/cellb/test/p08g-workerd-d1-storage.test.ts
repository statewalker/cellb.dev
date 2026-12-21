import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import workerdBinary from "workerd";
import { D1DatabaseObject } from "../src/bindings/d1.js";
import { workerdUniqueKey } from "../src/bucket/workerd-format.js";
import { idFromName } from "../src/core/id.js";
import { createCellRuntime, runInDurableObject } from "../src/index.js";
import { loadProject, nodeSqliteOpener } from "../src/node.js";

// A D1 database as `workerd serve --data-dir` stores it (statewalker/cellb.dev#274): one object of
// workerd's D1 Worker's class `D1Database` (namespace uniqueKey `D1Database`), named by the
// database's id, its tables in the object's own SQLite database:
//   <data>/d1/D1Database/<idFromName("D1Database", <database id>)>.sqlite
// CellB, in workerd's storage format, runs workerd's own D1 Worker (vendor/workerd-d1): the same
// requests leave an object of the same id holding the same database.

const bin =
  typeof workerdBinary === "string"
    ? workerdBinary
    : (workerdBinary as unknown as { default: string }).default;
// workerd serve bundles the Worker with esbuild: the one cellb depends on.
const esbuild = (() => {
  try {
    const r = createRequire(createRequire(import.meta.url).resolve("esbuild"));
    return r.resolve(`@esbuild/${process.platform}-${process.arch}/bin/esbuild`);
  } catch {
    return undefined;
  }
})();

const WORKER = `export default {
  async fetch(request, env) {
    const { exec, sql, params = [] } = await request.json();
    if (exec) return Response.json(await env.DB.exec(exec));
    const { results, meta } = await env.DB.prepare(sql).bind(...params).run();
    return Response.json({ results, changes: meta.changes, last_row_id: meta.last_row_id });
  },
};
`;
const DATABASE_ID = "p08g-db";
const CONFIG = {
  name: "p08g",
  main: "index.js",
  compatibility_date: "2026-01-01",
  d1_databases: [{ binding: "DB", database_name: "p08g", database_id: DATABASE_ID }],
};
const REQUESTS = [
  {
    exec: "CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, n REAL, b BLOB);\nCREATE INDEX entries_name ON entries (name);",
  },
  { sql: "INSERT INTO entries (name, n, b) VALUES (?, ?, ?)", params: ["ada", 1.5, [1, 2, 3]] },
  { sql: "INSERT INTO entries (name, n) VALUES (?, ?), (?, ?)", params: ["bob", 2, "cy", null] },
  { sql: "UPDATE entries SET n = n * 2 WHERE name = ?", params: ["ada"] },
  { sql: "DELETE FROM entries WHERE name = ?", params: ["bob"] },
  { exec: "CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;" },
  { sql: "INSERT INTO kv VALUES (?, ?), (?, ?)", params: ["a", "1", "b", "2"] },
  { sql: "SELECT * FROM entries ORDER BY id" },
];

const temps: string[] = [];
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
};
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

function projectDir(): string {
  const dir = temp("p08g-project-");
  writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify(CONFIG, null, 2));
  writeFileSync(join(dir, "index.js"), WORKER);
  return dir;
}

const freePort = () =>
  new Promise<number>((res) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => res(port));
    });
  });

/** Runs REQUESTS on `workerd serve`; answers what each returned and its data directory. */
async function onWorkerd(): Promise<{ answers: unknown[]; data: string }> {
  const dir = projectDir();
  const data = temp("p08g-workerd-");
  const port = await freePort();
  const proc: ChildProcess = spawn(
    bin,
    [
      "serve",
      "--experimental",
      join(dir, "wrangler.jsonc"),
      "-s",
      `http=127.0.0.1:${port}`,
      "--data-dir",
      data,
    ],
    {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, WORKERD_ESBUILD: esbuild },
    },
  );
  let output = "";
  await new Promise<void>((res, rej) => {
    const on = (b: Buffer) => {
      output += b;
      if (output.includes("Listening on")) res();
    };
    proc.stdout?.on("data", on);
    proc.stderr?.on("data", on);
    proc.on("exit", (code) => rej(new Error(`workerd exited (${code}): ${output}`)));
    setTimeout(() => rej(new Error(`workerd did not start: ${output}`)), 30_000);
  });
  proc.removeAllListeners("exit");
  try {
    const answers = [];
    for (const body of REQUESTS) {
      const res = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      answers.push(await res.json());
    }
    return { answers, data };
  } finally {
    proc.kill("SIGINT");
    await new Promise((r) => proc.once("exit", r));
  }
}

/** Runs REQUESTS on CellB, in workerd's storage format, its SQLite files under its data dir. */
async function onCellb(): Promise<{ answers: unknown[]; data: string }> {
  const data = temp("p08g-cellb-");
  mkdirSync(data, { recursive: true });
  const project = await loadProject(projectDir(), { data, format: "workerd" });
  try {
    const answers = [];
    for (const body of REQUESTS) {
      const res = await project.fetch(
        new Request("http://x/", { method: "POST", body: JSON.stringify(body) }),
      );
      answers.push(await res.json());
    }
    return { answers, data };
  } finally {
    await project.close();
  }
}

/** A SQLite database as its content: settings, schema, every table's rows in rowid order. */
function canonical(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const pragma = (name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get() ?? {})[0];
    const schema = db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name")
      .all();
    const tables: Record<string, unknown[]> = {};
    for (const { name, sql } of schema as { name: string; sql: string | null }[]) {
      if (!sql?.startsWith("CREATE TABLE")) continue;
      const order = /WITHOUT ROWID/i.test(sql) ? "1" : "rowid";
      tables[name] = db.prepare(`SELECT * FROM "${name}" ORDER BY ${order}`).all();
    }
    return {
      settings: Object.fromEntries(
        ["page_size", "auto_vacuum", "user_version", "encoding", "journal_mode"].map((p) => [
          p,
          pragma(p),
        ]),
      ),
      schema,
      tables,
    };
  } finally {
    db.close();
  }
}

const sqliteFiles = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".sqlite"));

describe.skipIf(!esbuild)("P08g a D1 database stored as workerd serve stores it", () => {
  it("the same requests leave the same object id and the same database", async () => {
    const workerd = await onWorkerd();
    const cellb = await onCellb();
    expect(cellb.answers).toEqual(workerd.answers);

    const id = idFromName("D1Database", DATABASE_ID).toString();
    const wanted = join("d1", "D1Database", `${id}.sqlite`);
    expect(sqliteFiles(workerd.data)).toContain(wanted);
    // CellB's object of that id (named by its cell, `<storage>/<id>`).
    const ours = sqliteFiles(cellb.data).filter((f) => f.includes(id));
    expect(ours).toHaveLength(1);
    expect(canonical(join(cellb.data, ours[0]))).toEqual(canonical(join(workerd.data, wanted)));
  }, 60_000);
});

/** What CellB 0.x stored in workerd's format: the object `__D1Database`, celld's namespace key. */
async function storeTheOldWay(data: string, statements: string[]) {
  const rt = createCellRuntime({
    worker: { __D1Database: D1DatabaseObject, default: {} },
    durableObjects: { D1: { className: "__D1Database" } },
    namespaceKeys: { __D1Database: "cells:v1:d1:__D1Database" },
    openSql: nodeSqliteOpener(data),
    format: "workerd",
  });
  // biome-ignore lint/suspicious/noExplicitAny: a namespace of the runtime
  const stub = (rt.env.D1 as any).getByName(DATABASE_ID);
  // biome-ignore lint/suspicious/noExplicitAny: the object's ctx
  const rows = await runInDurableObject(stub, async (_o, ctx: any) => {
    for (const s of statements) ctx.storage.sql.exec(s);
    return ctx.storage.sql.exec("SELECT * FROM entries ORDER BY id").toArray();
  });
  await rt.close();
  return rows;
}

describe("P08g a D1 database CellB stored before moves to workerd's object", () => {
  const OLD = [
    "CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, n REAL, b BLOB)",
    "CREATE INDEX entries_name ON entries (name)",
    "CREATE TABLE log (what TEXT)",
    "CREATE TRIGGER entries_log AFTER INSERT ON entries BEGIN INSERT INTO log VALUES (new.name); END",
    "INSERT INTO entries (name, n, b) VALUES ('ada', 1.5, x'010203'), ('bob', 2, NULL)",
    "CREATE VIEW names AS SELECT name FROM entries",
  ];
  const ask = async (data: string, body: unknown) => {
    const project = await loadProject(projectDir(), { data, format: "workerd" });
    try {
      const res = await project.fetch(
        new Request("http://x/", { method: "POST", body: JSON.stringify(body) }),
      );
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(text);
      }
    } finally {
      await project.close();
    }
  };

  it("on its first open, with its rows, indexes, triggers and views; once", async () => {
    const data = temp("p08g-move-");
    const before = await storeTheOldWay(data, OLD);
    expect(before).toHaveLength(2);
    const moved = await ask(data, { sql: "SELECT id, name, n, b FROM entries ORDER BY id" });
    expect(moved).toMatchObject({
      results: [
        { id: 1, name: "ada", n: 1.5, b: [1, 2, 3] },
        { id: 2, name: "bob", n: 2, b: null },
      ],
    });
    // The trigger came after the rows (it did not fire on the copy), and works.
    expect(await ask(data, { sql: "SELECT what FROM log ORDER BY rowid" })).toMatchObject({
      results: [{ what: "ada" }, { what: "bob" }],
    });
    await ask(data, { sql: "INSERT INTO entries (name) VALUES (?)", params: ["cy"] });
    expect(await ask(data, { sql: "SELECT name FROM names ORDER BY name" })).toMatchObject({
      results: [{ name: "ada" }, { name: "bob" }, { name: "cy" }],
    });
    // AUTOINCREMENT continues from the old sequence; the copy is not made twice.
    expect(await ask(data, { sql: "SELECT seq FROM sqlite_sequence" })).toMatchObject({
      results: [{ seq: 3 }],
    });
    // The new object is the one workerd serve would hold; the old one keeps its rows (rollback).
    const id = idFromName("D1Database", DATABASE_ID).toString();
    expect(sqliteFiles(data).some((f) => f.includes(id))).toBe(true);
    expect(await storeTheOldWay(data, [])).toEqual(before);
  });

  it("with generated columns, which are computed again, never copied", async () => {
    const data = temp("p08g-gen-");
    await storeTheOldWay(data, [
      "CREATE TABLE t (a INTEGER, b INTEGER GENERATED ALWAYS AS (a * 2) VIRTUAL, c INTEGER GENERATED ALWAYS AS (a + 1) STORED)",
      "INSERT INTO t (a) VALUES (1), (5)",
      "CREATE TABLE entries (id INTEGER)",
    ]);
    expect(await ask(data, { sql: "SELECT a, b, c FROM t ORDER BY a" })).toMatchObject({
      results: [
        { a: 1, b: 2, c: 2 },
        { a: 5, b: 10, c: 6 },
      ],
    });
  });

  it("with full-text tables (FTS5), searchable after the move, their rowids kept", async () => {
    const data = temp("p08g-fts5-");
    await storeTheOldWay(data, [
      "CREATE VIRTUAL TABLE docs USING fts5(title, body)",
      "INSERT INTO docs (rowid, title, body) VALUES (10, 'one', 'hello world'), (20, 'two', 'other'), (30, 'three', 'world again')",
      "CREATE TABLE entries (id INTEGER)",
    ]);
    expect(
      await ask(data, {
        sql: "SELECT rowid AS r, title FROM docs WHERE docs MATCH 'world' ORDER BY rowid",
      }),
    ).toMatchObject({
      results: [
        { r: 10, title: "one" },
        { r: 30, title: "three" },
      ],
    });
    // Opened again, the moved database is whole.
    expect(await ask(data, { sql: "SELECT count(*) AS n FROM docs" })).toMatchObject({
      results: [{ n: 3 }],
    });
  });

  it("with an external-content FTS5 index kept by triggers, its joins on rowid still right", async () => {
    const data = temp("p08g-fts5-ext-");
    await storeTheOldWay(data, [
      "CREATE TABLE posts (id INTEGER PRIMARY KEY, body TEXT)",
      "CREATE VIRTUAL TABLE posts_fts USING fts5(body, content='posts', content_rowid='id')",
      "CREATE TRIGGER posts_ai AFTER INSERT ON posts BEGIN INSERT INTO posts_fts (rowid, body) VALUES (new.id, new.body); END",
      "INSERT INTO posts (id, body) VALUES (3, 'red apple'), (7, 'green pear'), (9, 'red cherry')",
      "CREATE TABLE entries (id INTEGER)",
    ]);
    const red = {
      sql: "SELECT posts.id, posts.body FROM posts_fts JOIN posts ON posts.id = posts_fts.rowid WHERE posts_fts MATCH 'red' ORDER BY posts.id",
    };
    expect(await ask(data, red)).toMatchObject({
      results: [
        { id: 3, body: "red apple" },
        { id: 9, body: "red cherry" },
      ],
    });
    // The trigger was made after the copy and indexes what comes next.
    await ask(data, { sql: "INSERT INTO posts (id, body) VALUES (12, 'red plum')" });
    expect((await ask(data, red)).results).toHaveLength(3);
  });

  it("keeps the rowids of a table without an INTEGER PRIMARY KEY", async () => {
    const data = temp("p08g-rowid-");
    await storeTheOldWay(data, [
      "CREATE TABLE notes (body TEXT)",
      "INSERT INTO notes (body) VALUES ('a'), ('b'), ('c')",
      "DELETE FROM notes WHERE body = 'a'",
      "CREATE TABLE entries (id INTEGER)",
    ]);
    expect(
      await ask(data, { sql: "SELECT rowid AS r, body FROM notes ORDER BY rowid" }),
    ).toMatchObject({
      results: [
        { r: 2, body: "b" },
        { r: 3, body: "c" },
      ],
    });
  });

  it("a database dropped empty after the move is not filled again from the old one", async () => {
    const data = temp("p08g-drop-");
    await storeTheOldWay(data, OLD);
    await ask(data, { sql: "SELECT 1" });
    await ask(data, { exec: "DROP VIEW names;\nDROP TABLE entries;\nDROP TABLE log;" });
    expect(
      await ask(data, {
        sql: "SELECT count(*) AS n FROM sqlite_schema WHERE name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
      }),
    ).toMatchObject({
      results: [{ n: 1 }], // sqlite_sequence
    });
    const again = await ask(data, {
      sql: "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'entries'",
    });
    expect(again).toMatchObject({ results: [] });
  });
});

describe("P08g workerd's D1 objects in a bucket", () => {
  it("are keyed by workerd's D1 namespace (uniqueKey `D1Database`), not the script's", () => {
    expect(workerdUniqueKey("any-script", "__D1Database_workerd")).toBe("D1Database");
    // The objects CellB kept before stay where they were.
    expect(workerdUniqueKey("app", "__D1Database")).toBe("app-__D1Database");
  });
});
