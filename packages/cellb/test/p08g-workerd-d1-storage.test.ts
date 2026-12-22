import { type ChildProcess, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import workerdBinary from "workerd";
import { D1_LEGACY, D1DatabaseObject, LegacyD1Object } from "../src/bindings/d1.js";
import { workerdUniqueKey } from "../src/bucket/workerd-format.js";
import { idFromName } from "../src/core/id.js";
import { withShadowTablesWritable } from "../src/core/sql-storage.js";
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

function projectDir(worker = WORKER): string {
  const dir = temp("p08g-project-");
  writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify(CONFIG, null, 2));
  writeFileSync(join(dir, "index.js"), worker);
  return dir;
}

/** WORKER, answering what a query threw as `{ error }`. */
const CATCHING_WORKER = WORKER.replace(
  "async fetch(request, env) {",
  "async fetch(request, env) {\n    try { return await this.run(request, env); } catch (e) { return Response.json({ error: String(e?.message ?? e) }); }\n  },\n  async run(request, env) {",
);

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
    // As an older CellB on Node 22, whose SQLite had no defensive mode: a fixture may damage a
    // virtual table's shadow tables (Node 24's node:sqlite refuses that by default).
    withShadowTablesWritable(ctx.storage.sql, () => {
      for (const s of statements) ctx.storage.sql.exec(s);
    });
    return ctx.storage.sql.exec("SELECT * FROM entries ORDER BY id").toArray();
  });
  await rt.close();
  return rows;
}

/** Runs `fn` in the object an older CellB kept the database in (see storeTheOldWay). */
async function inTheOldObject<T>(
  data: string,
  // biome-ignore lint/suspicious/noExplicitAny: the object's ctx
  fn: (ctx: any) => T,
): Promise<Awaited<T>> {
  const rt = createCellRuntime({
    worker: { __D1Database: D1DatabaseObject, default: {} },
    durableObjects: { D1: { className: "__D1Database" } },
    namespaceKeys: { __D1Database: "cells:v1:d1:__D1Database" },
    openSql: nodeSqliteOpener(data),
    format: "workerd",
  });
  try {
    // biome-ignore lint/suspicious/noExplicitAny: a namespace of the runtime
    const stub = (rt.env.D1 as any).getByName(DATABASE_ID);
    // biome-ignore lint/suspicious/noExplicitAny: the object's ctx
    return await runInDurableObject(stub, async (_o, ctx: any) => fn(ctx));
  } finally {
    await rt.close();
  }
}

/** The application's tables in the database of workerd's D1 object (none before a move). */
function applicationTables(data: string): string[] {
  const id = idFromName("D1Database", DATABASE_ID).toString();
  const file = sqliteFiles(data).find((f) => f.includes(id));
  if (!file) return [];
  const db = new DatabaseSync(join(data, file), { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
      )
      .all()
      .map((r) => String(r.name));
  } finally {
    db.close();
  }
}

/** Every row of every table the old object keeps, and whether it is marked moved. */
const oldContents = (data: string) =>
  inTheOldObject(data, (ctx) => {
    const sql = ctx.storage.sql;
    const tables = sql
      .exec(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name",
      )
      .toArray()
      .map((r: { name: string }) => r.name);
    const rows = Object.fromEntries(
      tables.map((t: string) => [
        t,
        sql
          .exec(`SELECT * FROM "${t.replace(/"/g, '""')}"`)
          .raw()
          .toArray(),
      ]),
    );
    return {
      rows,
      moved: ctx.storage.kv.get("cellb:d1-moved-to-workerd-D1Database") !== undefined,
    };
  });

/** A database as an older CellB kept it: rows, an index, a trigger and a view. */
const OLD_DATABASE = [
  "CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, n REAL, b BLOB)",
  "CREATE INDEX entries_name ON entries (name)",
  "CREATE TABLE log (what TEXT)",
  "CREATE TRIGGER entries_log AFTER INSERT ON entries BEGIN INSERT INTO log VALUES (new.name); END",
  "INSERT INTO entries (name, n, b) VALUES ('ada', 1.5, x'010203'), ('bob', 2, NULL)",
  "CREATE VIEW names AS SELECT name FROM entries",
];

describe("P08g a D1 database CellB stored before moves to workerd's object", () => {
  const OLD = OLD_DATABASE;
  const ask = async (data: string, body: unknown, worker?: string) => {
    const project = await loadProject(projectDir(worker), { data, format: "workerd" });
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

  // statewalker/cellb.dev#529: a contentless index stores no text, so rebuilding it from its
  // columns (NULL) left it empty; its shadow tables are copied as they are, as `sqlite3 .dump`
  // keeps them.
  it("with a contentless FTS5 index, which still finds its rows", async () => {
    const data = temp("p08g-fts5-contentless-");
    await storeTheOldWay(data, [
      "CREATE VIRTUAL TABLE terms USING fts5(body, content='')",
      "INSERT INTO terms (rowid, body) VALUES (4, 'red apple'), (8, 'green pear'), (15, 'red cherry')",
      "CREATE VIRTUAL TABLE tags USING fts5(tag, content='', contentless_delete=1)",
      "INSERT INTO tags (rowid, tag) VALUES (1, 'alpha beta'), (2, 'beta'), (3, 'gamma')",
      "CREATE TABLE entries (id INTEGER)",
    ]);
    expect(
      await ask(data, {
        sql: "SELECT rowid AS r FROM terms WHERE terms MATCH 'red' ORDER BY rowid",
      }),
    ).toMatchObject({ results: [{ r: 4 }, { r: 15 }] });
    expect(
      await ask(data, {
        sql: "SELECT rowid AS r FROM tags WHERE tags MATCH 'beta' ORDER BY rowid",
      }),
    ).toMatchObject({ results: [{ r: 1 }, { r: 2 }] });
    // The moved indexes are whole: they take writes and deletes as before.
    await ask(data, { sql: "DELETE FROM tags WHERE rowid = 1" });
    await ask(data, { sql: "INSERT INTO terms (rowid, body) VALUES (16, 'red plum')" });
    expect(
      await ask(data, {
        sql: "SELECT rowid AS r FROM tags WHERE tags MATCH 'beta' ORDER BY rowid",
      }),
    ).toMatchObject({ results: [{ r: 2 }] });
    expect(
      (await ask(data, { sql: "SELECT rowid FROM terms WHERE terms MATCH 'red'" })).results,
    ).toHaveLength(3);
    expect(
      await ask(data, { sql: "INSERT INTO terms (terms) VALUES ('integrity-check')" }),
    ).toMatchObject({ results: [] });
  });

  // A table is a virtual table's own only as SQLite tells (`PRAGMA table_list`), never by its
  // name alone: `docs_archive` beside the full-text table `docs` is the application's.
  it("with a table named as a virtual table's own would be", async () => {
    const data = temp("p08g-fts5-named-");
    await storeTheOldWay(data, [
      "CREATE VIRTUAL TABLE docs USING fts5(body)",
      "INSERT INTO docs (rowid, body) VALUES (1, 'hello world')",
      "CREATE TABLE docs_archive (id INTEGER PRIMARY KEY, body TEXT)",
      "INSERT INTO docs_archive VALUES (5, 'old news')",
      "CREATE TABLE entries (id INTEGER)",
    ]);
    expect(await ask(data, { sql: "SELECT id, body FROM docs_archive" })).toMatchObject({
      results: [{ id: 5, body: "old news" }],
    });
    expect(
      await ask(data, { sql: "SELECT rowid AS r FROM docs WHERE docs MATCH 'hello'" }),
    ).toMatchObject({ results: [{ r: 1 }] });
  });

  it("with an R*Tree index, its ids and boxes kept", async () => {
    const data = temp("p08g-rtree-");
    await storeTheOldWay(data, [
      "CREATE VIRTUAL TABLE boxes USING rtree(id, minX, maxX, minY, maxY, +label)",
      "INSERT INTO boxes VALUES (7, 0, 1, 0, 1, 'a'), (21, 5, 6, 5, 6, 'b'), (40, 0.5, 5.5, 0.5, 5.5, 'c')",
      "CREATE TABLE entries (id INTEGER)",
    ]);
    expect(
      await ask(data, {
        sql: "SELECT id, label FROM boxes WHERE maxX >= 5 AND minX <= 6 ORDER BY id",
      }),
    ).toMatchObject({
      results: [
        { id: 21, label: "b" },
        { id: 40, label: "c" },
      ],
    });
    expect(await ask(data, { sql: "SELECT rtreecheck('boxes') AS c" })).toMatchObject({
      results: [{ c: "ok" }],
    });
  });

  // The move proves the copy before it keeps it: an index that does not check out leaves the
  // database where it was (whole, not marked moved), and the open says why.
  it("refuses a copy that does not prove whole, and keeps the old database", async () => {
    const data = temp("p08g-refused-");
    await storeTheOldWay(data, [
      "CREATE VIRTUAL TABLE docs USING fts5(body)",
      "INSERT INTO docs (rowid, body) VALUES (1, 'hello world'), (2, 'other')",
      "CREATE TABLE entries (id INTEGER)",
      // a damaged index: its averages record no longer matches the rows
      "UPDATE docs_data SET block = x'00' WHERE id = 10",
    ]);
    const before = await oldContents(data);
    const answer = await ask(data, { sql: "SELECT count(*) AS n FROM docs" }, CATCHING_WORKER);
    expect(answer.error).toMatch(/could not move .*docs.*it stays where CellB kept it/);
    expect(await oldContents(data)).toEqual(before);
    expect(before.moved).toBe(false);
    // and the new object holds none of it: its transaction rolled back
    expect(applicationTables(data)).toEqual([]);
  });

  // A table the old database holds but this SQLite cannot read (a module it lacks): the move
  // stops at its first step, writing nothing.
  it("refuses a table it cannot read, and keeps the old database", async () => {
    const data = temp("p08g-module-");
    await storeTheOldWay(data, OLD);
    const [file] = sqliteFiles(data);
    const raw = new DatabaseSync(join(data, file));
    // writable_schema is refused in defensive mode, on by default in Node 24's node:sqlite.
    (raw as { enableDefensive?: (on: boolean) => void }).enableDefensive?.(false);
    try {
      raw.exec("PRAGMA writable_schema = ON");
      raw.exec(
        "INSERT INTO sqlite_schema (type, name, tbl_name, rootpage, sql) VALUES ('table', 'vecs', 'vecs', 0, 'CREATE VIRTUAL TABLE vecs USING vec0(embedding float[2])')",
      );
    } finally {
      raw.close();
    }
    const answer = await ask(data, { sql: "SELECT count(*) AS n FROM entries" }, CATCHING_WORKER);
    expect(answer.error).toMatch(/could not move .*vec0.*it stays where CellB kept it/);
    expect(applicationTables(data)).toEqual([]);
    const old = await inTheOldObject(data, (ctx) => ({
      rows: ctx.storage.sql.exec("SELECT id, name FROM entries ORDER BY id").toArray(),
      moved: ctx.storage.kv.get("cellb:d1-moved-to-workerd-D1Database") !== undefined,
    }));
    expect(old).toEqual({
      rows: [
        { id: 1, name: "ada" },
        { id: 2, name: "bob" },
      ],
      moved: false,
    });
  });

  // A move that stopped after its copy committed, before the old object was marked moved (the
  // node died between them): the next open copies nothing again, and marks the old object, so a
  // database dropped empty later is not filled again from it.
  it("is finished by the next open when it stopped before the old database was marked", async () => {
    const data = temp("p08g-unmarked-");
    await storeTheOldWay(data, OLD);
    const first = await ask(data, { sql: "SELECT id, name FROM entries ORDER BY id" });
    await inTheOldObject(data, (ctx) =>
      ctx.storage.kv.delete("cellb:d1-moved-to-workerd-D1Database"),
    );
    expect((await oldContents(data)).moved).toBe(false);
    expect(await ask(data, { sql: "SELECT id, name FROM entries ORDER BY id" })).toMatchObject({
      results: first.results,
    });
    expect(await ask(data, { sql: "SELECT count(*) AS n FROM log" })).toMatchObject({
      results: [{ n: 2 }],
    });
    expect((await oldContents(data)).moved).toBe(true);
    await ask(data, { exec: "DROP VIEW names;\nDROP TABLE entries;\nDROP TABLE log;" });
    expect(
      await ask(data, {
        sql: "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'entries'",
      }),
    ).toMatchObject({ results: [] });
  });

  // On a fleet node a commit is durable once its log is in the bucket, cell by cell: the old
  // object is marked moved only after the copy is, or a node that took the database over after a
  // crash could find the old one marked and the copy not there.
  it("marks the old database moved only once the copy is durable", async () => {
    const data = temp("p08g-durable-");
    await storeTheOldWay(data, OLD);
    // Whether workerd's D1 object holds the copy (read through a connection of its own).
    const holdsCopy = () => {
      const id = idFromName("D1Database", DATABASE_ID).toString();
      const file = sqliteFiles(data).find((f) => f.includes(id));
      if (!file) return false;
      const db = new DatabaseSync(join(data, file), { readOnly: true });
      try {
        return db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'entries'").all().length > 0;
      } finally {
        db.close();
      }
    };
    let copyDurable = false;
    /** For each commit of the old object, whether the copy was durable by then. */
    const oldCommits: boolean[] = [];
    const d1Env: Record<string, unknown> = {};
    const rt = createCellRuntime({
      worker: { __D1Database: D1DatabaseObject, __D1Legacy: LegacyD1Object, default: {} },
      durableObjects: {
        OBJECTS: {
          className: "__D1Database",
          env: d1Env,
          workerdState: { dir: "d1/D1Database", uniqueKey: "D1Database" },
        },
        LEGACY: { className: "__D1Legacy", storageName: "__D1Database" },
      },
      namespaceKeys: { __D1Database: "cells:v1:d1:__D1Database" },
      openSql: nodeSqliteOpener(data),
      format: "workerd",
      storage: {
        durability: {
          // A commit of workerd's D1 object takes a while to be durable (an upload); the old
          // object's does not.
          committed: async (cellKey) => {
            if (cellKey.startsWith("__D1Database/")) {
              oldCommits.push(copyDurable);
              return;
            }
            const copied = holdsCopy();
            await new Promise((r) => setTimeout(r, 50));
            if (copied) copyDurable = true;
          },
        },
      },
    });
    try {
      d1Env.DATABASE = rt.env.OBJECTS;
      d1Env[D1_LEGACY] = rt.env.LEGACY;
      // biome-ignore lint/suspicious/noExplicitAny: a namespace of the runtime
      const stub = (rt.env.OBJECTS as any).getByName(DATABASE_ID);
      // biome-ignore lint/suspicious/noExplicitAny: the object's ctx
      const rows = await runInDurableObject(stub, (_o, ctx: any) =>
        ctx.storage.sql.exec("SELECT name FROM entries ORDER BY id").toArray(),
      );
      expect(rows).toEqual([{ name: "ada" }, { name: "bob" }]);
    } finally {
      await rt.close();
    }
    // The old object's last commit is its mark.
    expect(oldCommits.at(-1)).toBe(true);
    expect((await oldContents(data)).moved).toBe(true);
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

/**
 * Calls `fn` right before each SQL statement that writes to a database file whose path `file`
 * matches (SQLite's own, through node:sqlite), until the returned function is called. What the
 * files hold then is what a crash at that point (the process killed) leaves on disk.
 */
function beforeEachWrite(file: RegExp, fn: () => void): () => void {
  const ofIt = (db: DatabaseSync) => file.test(db.location() ?? "");
  // A statement that only reads leaves the files as they were: a crash before it is one before
  // the next write.
  const writes = (sql: string) => !/^\s*(SELECT|EXPLAIN|PRAGMA\s+\w+\s*;?\s*$)/i.test(sql);
  const counted = new WeakSet<object>();
  const db = DatabaseSync.prototype;
  const st = StatementSync.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
  const { prepare, exec } = db;
  const runs = Object.fromEntries(["run", "all", "get", "iterate"].map((m) => [m, st[m]]));
  db.prepare = function (this: DatabaseSync, sql: string, ...rest: unknown[]) {
    const s = (prepare as (...a: unknown[]) => object).call(this, sql, ...rest);
    if (ofIt(this) && writes(sql)) counted.add(s);
    return s;
  } as typeof prepare;
  db.exec = function (this: DatabaseSync, sql: string) {
    if (ofIt(this) && writes(sql)) fn();
    return exec.call(this, sql);
  };
  for (const [m, f] of Object.entries(runs))
    st[m] = function (this: object, ...args: unknown[]) {
      if (counted.has(this)) fn();
      return f.apply(this, args);
    };
  return () => {
    db.prepare = prepare;
    db.exec = exec;
    Object.assign(st, runs);
  };
}

// statewalker/cellb.dev#529: the move must never lose or corrupt what is there. Killed before any
// of the statements that write to either database's file (each step of the move: the copy's
// tables, rows, proof, indexes, its commit, the old object's mark), the next open finds the
// database whole, copied once, and the old object's rows as they were.
describe("P08g a D1 database's move, killed at each of its writes", () => {
  it("leaves the database whole for the next open, and the old one as it was", async () => {
    const template = temp("p08g-crash-template-");
    await storeTheOldWay(template, [
      ...OLD_DATABASE,
      "CREATE VIRTUAL TABLE terms USING fts5(body, content='')",
      "INSERT INTO terms (rowid, body) VALUES (4, 'red apple'), (15, 'red cherry')",
    ]);
    const before = (await oldContents(template)).rows;
    // A Worker answering each of `queries`' rows, in one request.
    const dir = projectDir(`export default {
  async fetch(request, env) {
    const { queries } = await request.json();
    const out = [];
    for (const sql of queries) out.push((await env.DB.prepare(sql).all()).results);
    return Response.json(out);
  },
};
`);
    const ask = async (data: string) => {
      const project = await loadProject(dir, { data, format: "workerd" });
      try {
        const res = await project.fetch(
          new Request("http://x/", {
            method: "POST",
            body: JSON.stringify({
              queries: [
                "SELECT id, name, n FROM entries ORDER BY id",
                "SELECT rowid AS r FROM terms WHERE terms MATCH 'red' ORDER BY rowid",
                "SELECT what FROM log ORDER BY rowid",
              ],
            }),
          }),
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
    // Whole, its full-text index too, copied once (the trigger, made after the rows, never fired
    // on them).
    const whole = [
      [
        { id: 1, name: "ada", n: 1.5 },
        { id: 2, name: "bob", n: 2 },
      ],
      [{ r: 4 }, { r: 15 }],
      [{ what: "ada" }, { what: "bob" }],
    ];
    // One open that moves the database; before each of its writes to either object's file, the
    // data directory as a crash then would leave it.
    const data = temp("p08g-crash-run-");
    cpSync(template, data, { recursive: true });
    const crashes: string[] = [];
    const stop = beforeEachWrite(/D1Database/, () => {
      const at = temp(`p08g-crash-${crashes.length + 1}-`);
      cpSync(data, at, { recursive: true });
      crashes.push(at);
    });
    try {
      expect(await ask(data)).toEqual(whole);
    } finally {
      stop();
    }
    expect(crashes.length).toBeGreaterThan(5);
    // On each, the next open moves the database, or finds it moved.
    for (let i = 0; i < crashes.length; i += 4) {
      const after = await Promise.all(
        crashes.slice(i, i + 4).map(async (at, j) => ({
          write: i + j + 1,
          answer: await ask(at),
          old: await oldContents(at),
        })),
      );
      for (const { write, answer, old } of after) {
        expect(answer, `crashed before write ${write}`).toEqual(whole);
        expect(old.rows, `crashed before write ${write}`).toEqual(before);
        expect(old.moved, `crashed before write ${write}`).toBe(true);
      }
    }
  }, 120_000);
});

describe("P08g workerd's D1 objects in a bucket", () => {
  it("are keyed by workerd's D1 namespace (uniqueKey `D1Database`), not the script's", () => {
    expect(workerdUniqueKey("any-script", "__D1Database_workerd")).toBe("D1Database");
    // The objects CellB kept before stay where they were.
    expect(workerdUniqueKey("app", "__D1Database")).toBe("app-__D1Database");
  });
});
