import { type ChildProcess, spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import workerdBinary from "workerd";
import { DurableObject } from "../src/core/durable-object.js";
import { createCellRuntime, runInDurableObject } from "../src/index.js";
import { loadProject, nodeSqliteOpener } from "../src/node.js";

// CellB's data directory, in workerd's storage format, as `workerd serve --data-dir` keeps it
// (statewalker/cellb.dev#274): each Durable Object namespace in `<data>/<uniqueKey>/`
// (`<script>-<class key>`, the key from the wrangler migrations), each object in
// `<id>.sqlite`, its facets in `<id>.<n>.sqlite` named by `<id>.facets`, the namespace's
// alarms in `metadata.sqlite` (`_cf_ALARM`), and `cache/`. The same requests on workerd serve
// and on CellB leave the same files, byte for byte (both run SQLite 3.54.1, page size 4096,
// WAL checkpointed at shutdown), and each reads the directory the other wrote.

const bin =
  typeof workerdBinary === "string"
    ? workerdBinary
    : (workerdBinary as unknown as { default: string }).default;
const esbuild = (() => {
  try {
    const r = createRequire(createRequire(import.meta.url).resolve("esbuild"));
    return r.resolve(`@esbuild/${process.platform}-${process.arch}/bin/esbuild`);
  } catch {
    return undefined;
  }
})();

const temps: string[] = [];
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
};
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

const PROJECTS = join(import.meta.dirname, "..", "conformance", "projects");

/** A copy of a conformance project, so workerd serve's bundle stays out of the source tree. */
function copyProject(name: string): string {
  const dir = temp(`p08j-${name}-`);
  cpSync(join(PROJECTS, name), dir, { recursive: true });
  return dir;
}

/** A project of its own: wrangler.jsonc and index.js. */
function writeProject(config: object, worker: string): string {
  const dir = temp("p08j-project-");
  writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify(config, null, 2));
  writeFileSync(join(dir, "index.js"), worker);
  return dir;
}

const freePort = () =>
  new Promise<number>((res) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => res(port));
    });
  });

/** Asks `workerd serve` each path in turn; answers the bodies. */
async function onWorkerd(dir: string, data: string, paths: string[]): Promise<string[]> {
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
    for (const path of paths) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`);
      answers.push(await res.text());
    }
    return answers;
  } finally {
    const exited = new Promise((r) => proc.once("exit", r));
    proc.kill("SIGTERM");
    await exited;
  }
}

/** Asks CellB (workerd's storage format, its data under `data`) each path in turn. */
async function onCellb(dir: string, data: string, paths: string[]): Promise<string[]> {
  const project = await loadProject(dir, { data, format: "workerd" });
  try {
    const answers = [];
    for (const path of paths) {
      const res = await project.fetch(new Request(`http://x${path}`));
      answers.push(await res.text());
    }
    return answers;
  } finally {
    await project.close();
  }
}

/** Every entry under `dir`, directories ending in `/`, in name order. */
const entries = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((f) => (statSync(join(dir, f)).isDirectory() ? `${f}/` : f))
    .sort();

/** A SQLite database as its content: settings, schema, every table's rows. */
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
      const rows = db.prepare(`SELECT * FROM "${name}" ORDER BY ${order}`);
      rows.setReadBigInts(true); // `_cf_ALARM.scheduled_time` is in nanoseconds
      tables[name] = rows.all();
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

/**
 * Runs `paths` on both, each in a data directory of its own; compares the two directories.
 * `cellbProject`: the project CellB runs, when workerd serve cannot run the same one.
 */
async function compare(project: () => string, paths: string[], cellbProject = project) {
  const wd = temp("p08j-workerd-");
  const cb = temp("p08j-cellb-");
  const workerd = await onWorkerd(project(), wd, paths);
  const cellb = await onCellb(cellbProject(), cb, paths);
  expect(cellb).toEqual(workerd);
  expect(entries(cb)).toEqual(entries(wd));
  for (const f of entries(wd)) {
    if (f.endsWith("/")) continue;
    if (f.endsWith(".sqlite")) expect(canonical(join(cb, f)), f).toEqual(canonical(join(wd, f)));
    expect(readFileSync(join(cb, f)).equals(readFileSync(join(wd, f))), `${f} bytes`).toBe(true);
  }
  return { wd, cb, workerd };
}

// Objects of several classes; a class renamed (it keeps its key, `layout-Old`), a class deleted
// (its key not reused), an alarm far in the future (a row of `_cf_ALARM` with the object's name).
const LAYOUT_CONFIG = {
  name: "layout",
  main: "index.js",
  compatibility_date: "2026-01-01",
  durable_objects: {
    bindings: [
      { name: "CLOCK", class_name: "Clock" },
      { name: "R", class_name: "Renamed" },
      { name: "G", class_name: "Gone" },
    ],
  },
  migrations: [
    { tag: "v1", new_sqlite_classes: ["Old", "Gone", "Clock"] },
    { tag: "v2", renamed_classes: [{ from: "Old", to: "Renamed" }], deleted_classes: ["Gone"] },
    { tag: "v3", new_sqlite_classes: ["Gone"] },
  ],
};
const LAYOUT_WORKER = `import { DurableObject } from "cloudflare:workers";
export class Clock extends DurableObject {
  async fetch(request) {
    if (new URL(request.url).pathname.endsWith("/arm")) {
      await this.ctx.storage.setAlarm(4102444800000);
      await this.ctx.storage.put("armed", true);
    }
    if (new URL(request.url).pathname.endsWith("/off")) await this.ctx.storage.deleteAlarm();
    return Response.json({ alarm: await this.ctx.storage.getAlarm() });
  }
  alarm() {}
}
export class Renamed extends DurableObject {
  fetch() {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS t (n INTEGER)");
    sql.exec("INSERT INTO t VALUES (1)");
    return Response.json({ rows: sql.exec("SELECT count(*) AS n FROM t").one().n });
  }
}
export class Gone extends DurableObject {
  async fetch() {
    const n = ((await this.ctx.storage.get("n")) ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    return Response.json({ n });
  }
}
export default {
  fetch(request, env) {
    const [, ns, name, rest = ""] = new URL(request.url).pathname.split("/");
    return env[ns].getByName(name).fetch("http://x/" + rest);
  },
};
`;

// Every kind of storage at once: a user Durable Object, a D1 database without an id (named by its
// binding, statewalker/cellb.dev#516), KV, an R2 bucket and a queue (no consumer: the message
// stays in its shard).
const ALL_CONFIG = {
  name: "all",
  main: "index.js",
  compatibility_date: "2026-01-01",
  durable_objects: { bindings: [{ name: "C", class_name: "Counter" }] },
  migrations: [{ tag: "v1", new_sqlite_classes: ["Counter"] }],
  d1_databases: [{ binding: "DB", database_name: "named" }],
  kv_namespaces: [{ binding: "KV", id: "kv-1" }],
  r2_buckets: [{ binding: "B", bucket_name: "bucket" }],
  queues: { producers: [{ binding: "Q", queue: "work" }] },
};
const ALL_WORKER = `import { DurableObject } from "cloudflare:workers";
export class Counter extends DurableObject {
  async bump() {
    const n = ((await this.ctx.storage.get("n")) ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    return n;
  }
}
export default {
  async fetch(request, env) {
    const step = new URL(request.url).pathname.slice(1);
    switch (step) {
      case "do": return Response.json(await env.C.getByName("c").bump());
      case "d1":
        await env.DB.exec("CREATE TABLE IF NOT EXISTS t (v TEXT)");
        await env.DB.prepare("INSERT INTO t VALUES (?)").bind("x").run();
        return Response.json((await env.DB.prepare("SELECT count(*) AS n FROM t").first()).n);
      case "kv":
        await env.KV.put("small", "v");
        await env.KV.put("big", "y".repeat(5000));
        return Response.json(await env.KV.get("small"));
      case "r2":
        await env.B.put("k", "hello");
        return Response.json(await (await env.B.get("k")).text());
      case "q":
        await env.Q.send({ n: 1 });
        return Response.json("sent");
      case "read":
        return Response.json({
          do: await env.C.getByName("c").bump(),
          d1: (await env.DB.prepare("SELECT count(*) AS n FROM t").first()).n,
          kv: [await env.KV.get("small"), (await env.KV.get("big"))?.length],
          r2: await (await env.B.get("k"))?.text(),
        });
    }
    return new Response("?", { status: 404 });
  },
};
`;
const allProject = () => writeProject(ALL_CONFIG, ALL_WORKER);
const ALL_STEPS = ["/do", "/d1", "/kv", "/r2", "/q"];

/** Ids and names drawn at random (R2's blob names), as what they stand for. */
const R2_BLOB = /^r2\/blobs\/[0-9a-f]{32}$/;
const listed = (dir: string) => entries(dir).map((f) => (R2_BLOB.test(f) ? "r2/blobs/<blob>" : f));
/** A SQLite database's settings and schema, and how many rows each table holds. */
function shape(path: string) {
  const { settings, schema, tables } = canonical(path);
  return {
    settings,
    schema,
    counts: Object.fromEntries(Object.entries(tables).map(([t, rows]) => [t, rows.length])),
  };
}

describe.skipIf(!esbuild)("P08j CellB's data directory as workerd serve's", () => {
  it("an object on the SQL API: the same files, byte for byte", async () => {
    await compare(() => copyProject("sql-counter"), ["/", "/"]);
  }, 60_000);

  it("an object with a facet: `<id>.1.sqlite` and `<id>.facets`", async () => {
    await compare(() => copyProject("facet-store"), ["/", "/"]);
  }, 60_000);

  it("objects of many ids, the KV API and its values", async () => {
    await compare(() => copyProject("do-ids"), ["/"]);
    await compare(() => copyProject("kv-values"), ["/write", "/read"]);
  }, 120_000);

  it("namespaces keyed by the migrations; alarms in each namespace's metadata.sqlite", async () => {
    const project = () => writeProject(LAYOUT_CONFIG, LAYOUT_WORKER);
    const { wd } = await compare(project, [
      "/CLOCK/a/arm",
      "/CLOCK/b/arm",
      "/CLOCK/b/off",
      "/CLOCK/c/arm",
      "/R/r/",
      "/G/g/",
    ]);
    expect(entries(wd).filter((f) => f.endsWith("/"))).toEqual([
      "cache/",
      "layout-Clock/",
      "layout-Gone~1/",
      "layout-Old/",
    ]);
  }, 60_000);
});

// Facets deleted (`ctx.facets.delete`): workerd removes the facet's database and its facets'
// (server/factory/worker-factory-actor.c++, `deleteFacet`), and keeps their entries in
// `<id>.facets`, so that a facet of the name made again gets its number back. A facet that never
// ran is numbered as it is deleted.
const FACETS_CONFIG = {
  name: "facets",
  main: "index.js",
  compatibility_date: "2026-01-01",
  durable_objects: { bindings: [{ name: "P", class_name: "Parent" }] },
  migrations: [{ tag: "v1", new_sqlite_classes: ["Parent"] }],
};
const FACETS_WORKER = `import { DurableObject } from "cloudflare:workers";
export class Child extends DurableObject {
  async bump(inner) {
    const n = ((await this.ctx.storage.get("n")) ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    if (inner) await this.ctx.facets.get(inner, () => ({ class: this.ctx.exports.Child })).bump();
    return n;
  }
}
export class Parent extends DurableObject {
  facet(name) {
    return this.ctx.facets.get(name, () => ({ class: this.ctx.exports.Child }));
  }
  async fetch(request) {
    const [, op, name, inner] = new URL(request.url).pathname.split("/");
    if (op === "bump") return Response.json(await this.facet(name).bump(inner));
    await this.ctx.storage.put("seen", true);
    this.ctx.facets.delete(name);
    return Response.json("deleted");
  }
}
export default {
  fetch(request, env) {
    return env.P.getByName("p").fetch(request);
  },
};
`;

describe.skipIf(!esbuild)("P08j facets deleted as workerd serve deletes them", () => {
  it("the facet's files and its facets' go; the index keeps their numbers", async () => {
    const project = () => writeProject(FACETS_CONFIG, FACETS_WORKER);
    const { wd, workerd } = await compare(project, [
      "/bump/a/b",
      "/bump/c",
      "/delete/a",
      "/delete/never",
      "/bump/c",
      "/bump/a",
    ]);
    // a (1) and its b (2) went with the delete; a came back as 1, never got 4.
    expect(workerd).toEqual(["1", "1", '"deleted"', '"deleted"', "2", "1"]);
    // (Reading the databases left their -wal and -shm.)
    const kept = entries(wd).filter(
      (f) => f.startsWith("facets-Parent/") && !/-(wal|shm)$/.test(f),
    );
    expect(kept).toEqual([
      "facets-Parent/",
      expect.stringMatching(/\.1\.sqlite$/),
      expect.stringMatching(/\.3\.sqlite$/),
      expect.stringMatching(/\.facets$/),
      expect.stringMatching(/[0-9a-f]{64}\.sqlite$/),
      "facets-Parent/metadata.sqlite",
    ]);
  }, 60_000);
});

// A facet aborted, then deleted: CellB keeps an aborted facet's host for its next class (#500),
// so the delete closes it before the facet's files go, as workerd serve removes them.
const ABORTED_FACETS_WORKER = FACETS_WORKER.replace(
  `    await this.ctx.storage.put("seen", true);`,
  `    if (op === "abort") {
      this.ctx.facets.abort(name, new Error("stop"));
      return Response.json("aborted");
    }
    await this.ctx.storage.put("seen", true);`,
);

describe.skipIf(!esbuild)("P08j a facet aborted, then deleted", () => {
  it("its files and its facets' go, as workerd serve's; its next get() starts afresh", async () => {
    const project = () => writeProject(FACETS_CONFIG, ABORTED_FACETS_WORKER);
    const { workerd } = await compare(project, [
      "/bump/a/b",
      "/bump/a/b",
      "/abort/a",
      "/delete/a",
      "/bump/a",
    ]);
    expect(workerd).toEqual(["1", "2", '"aborted"', '"deleted"', "1"]);
  }, 60_000);
});

describe.skipIf(!esbuild)("P08j CellB's data directory with every kind of storage", () => {
  it("the same files where workerd serve keeps them; byte for byte but what is random", async () => {
    const wd = temp("p08j-workerd-");
    const cb = temp("p08j-cellb-");
    const answers = await onWorkerd(allProject(), wd, ALL_STEPS);
    expect(await onCellb(allProject(), cb, ALL_STEPS)).toEqual(answers);
    expect(listed(cb)).toEqual(listed(wd));
    for (const f of entries(wd).filter((f) => f.endsWith(".sqlite")))
      if (f.startsWith("queues/")) {
        // Message ids and times are drawn and read from the clock (p08h compares them).
        expect(shape(join(cb, f)), f).toEqual(shape(join(wd, f)));
      } else {
        expect(canonical(join(cb, f)), f).toEqual(canonical(join(wd, f)));
        expect(readFileSync(join(cb, f)).equals(readFileSync(join(wd, f))), `${f} bytes`).toBe(
          true,
        );
      }
    // R2's object record names its blob and its time (p274 compares them); its blob, the bytes.
    const blob = (d: string) => entries(d).find((f) => R2_BLOB.test(f)) as string;
    expect(readFileSync(join(cb, blob(cb))).equals(readFileSync(join(wd, blob(wd))))).toBe(true);
  }, 60_000);
});

describe.skipIf(!esbuild)("P08j each reads the directory the other wrote", () => {
  it("every kind of storage, both ways", async () => {
    const data = temp("p08j-all-");
    await onCellb(allProject(), data, ALL_STEPS);
    const read = (n: number) => JSON.stringify({ do: n, d1: 1, kv: ["v", 5000], r2: "hello" });
    expect(await onWorkerd(allProject(), data, ["/read"])).toEqual([read(2)]);
    expect(await onCellb(allProject(), data, ["/read"])).toEqual([read(3)]);
  }, 60_000);

  it("workerd serve continues CellB's objects, and CellB workerd serve's", async () => {
    const data = temp("p08j-shared-");
    const project = () => copyProject("facet-store");
    expect(await onCellb(project(), data, ["/", "/"])).toEqual([
      '{"facet":1,"parent":1}',
      '{"facet":2,"parent":2}',
    ]);
    expect(await onWorkerd(project(), data, ["/"])).toEqual(['{"facet":3,"parent":3}']);
    expect(await onCellb(project(), data, ["/"])).toEqual(['{"facet":4,"parent":4}']);
  }, 60_000);

  it("an alarm CellB armed is pending on workerd serve, and the reverse", async () => {
    const data = temp("p08j-alarm-");
    const project = () => writeProject(LAYOUT_CONFIG, LAYOUT_WORKER);
    await onCellb(project(), data, ["/CLOCK/a/arm"]);
    expect(await onWorkerd(project(), data, ["/CLOCK/a/", "/CLOCK/b/arm"])).toEqual([
      '{"alarm":4102444800000}',
      '{"alarm":4102444800000}',
    ]);
    expect(await onCellb(project(), data, ["/CLOCK/b/", "/CLOCK/a/off"])).toEqual([
      '{"alarm":4102444800000}',
      '{"alarm":null}',
    ]);
  }, 60_000);
});

// What CellB kept before (statewalker/cellb.dev#274): each object as `<storage>_<id>.sqlite` in the
// data directory, every alarm in `__cellb_alarms.sqlite`, the object's name in its
// `_cf_METADATA` (key 0x63656c6c), the class keys in `__cellb_migrations.sqlite`, R2 in
// `files/r2/`. On its first open the directory becomes workerd serve's.
class Clock extends DurableObject {
  alarm() {}
}
async function storeTheOldWay(data: string) {
  const open = nodeSqliteOpener(data);
  // The opener as it was: no namespace placed, flat names, CellB's own alarm index.
  const flat = Object.assign((k: string) => open(k), { has: open.has });
  const rt = createCellRuntime({
    worker: { Clock, default: {} },
    durableObjects: { CLOCK: { className: "Clock" } },
    scriptName: "layout",
    openSql: flat,
    format: "workerd",
  });
  // biome-ignore lint/suspicious/noExplicitAny: a namespace of the runtime
  const stub = (rt.env.CLOCK as any).getByName("a");
  const id = await runInDurableObject(stub, async (_o, ctx) => {
    await ctx.storage.put("armed", true);
    await ctx.storage.setAlarm(4102444800000);
    return ctx.id.toString();
  });
  await rt.close();
  const db = new DatabaseSync(join(data, `Clock_${id}.sqlite`));
  db.prepare("INSERT INTO _cf_METADATA VALUES (?, ?)").run(0x63656c6c, Buffer.from("a"));
  db.close();
  writeFileSync(join(data, "__cellb_migrations.sqlite"), "");
  return id;
}

describe.skipIf(!esbuild)("P08j CellB's earlier data directory moves in", () => {
  it("objects, alarms and names to where workerd serve keeps them, once", async () => {
    const data = temp("p08j-old-");
    const id = await storeTheOldWay(data);
    expect(entries(data)).toContain(`Clock_${id}.sqlite`);
    expect(entries(data)).toContain("__cellb_alarms.sqlite");
    expect(await onCellb(writeProject(LAYOUT_CONFIG, LAYOUT_WORKER), data, ["/CLOCK/a/"])).toEqual([
      '{"alarm":4102444800000}',
    ]);
    expect(entries(data).filter((f) => !f.startsWith("layout-") && f !== "cache/")).toEqual([]);
    const meta = new DatabaseSync(join(data, "layout-Clock", "metadata.sqlite"));
    const alarm = meta.prepare("SELECT actor_id, actor_name FROM _cf_ALARM").all();
    meta.close();
    expect(alarm).toEqual([{ actor_id: id, actor_name: "a" }]);
    const db = new DatabaseSync(join(data, "layout-Clock", `${id}.sqlite`));
    const keys = db.prepare("SELECT key FROM _cf_METADATA").all();
    db.close();
    expect(keys).toEqual([{ key: 1 }]);
    // workerd serve sees the object and its alarm.
    expect(
      await onWorkerd(writeProject(LAYOUT_CONFIG, LAYOUT_WORKER), data, ["/CLOCK/a/"]),
    ).toEqual(['{"alarm":4102444800000}']);
  }, 60_000);

  it("R2's store from `files/r2/` to `r2/`", async () => {
    const data = temp("p08j-r2-");
    await onCellb(allProject(), data, ALL_STEPS);
    mkdirSync(join(data, "files"));
    renameSync(join(data, "r2"), join(data, "files", "r2"));
    expect((await onCellb(allProject(), data, ["/read"]))[0]).toContain('"r2":"hello"');
    expect(existsSync(join(data, "files"))).toBe(false);
    expect((await onWorkerd(allProject(), data, ["/read"]))[0]).toContain('"r2":"hello"');
  }, 60_000);
});

// A class deleted (`deleted_classes`): workerd serve keeps its namespace's directory as it was,
// its objects and its metadata.sqlite (an alarm row included), and makes none for a class
// deleted before anything was stored.
const DROP_WORKER = `import { DurableObject } from "cloudflare:workers";
export class Keep extends DurableObject {
  async fetch() { await this.ctx.storage.put("k", 1); return new Response("keep"); }
}
export class Gone extends DurableObject {
  async fetch() {
    await this.ctx.storage.put("n", 1);
    await this.ctx.storage.setAlarm(4102444800000);
    return new Response("gone");
  }
  alarm() {}
}
export default {
  fetch(request, env) { return env[new URL(request.url).pathname.slice(1)].getByName("x").fetch(request); },
};
`;
const dropConfig = (deleted: boolean) => ({
  name: "drop",
  main: "index.js",
  compatibility_date: "2026-01-01",
  durable_objects: {
    bindings: [
      { name: "K", class_name: "Keep" },
      ...(deleted ? [] : [{ name: "G", class_name: "Gone" }]),
    ],
  },
  migrations: [
    { tag: "v1", new_sqlite_classes: ["Keep", "Gone"] },
    ...(deleted ? [{ tag: "v2", deleted_classes: ["Gone"] }] : []),
  ],
});

/** Every file under `dir` with its bytes, a database by its content (reading leaves -wal, -shm). */
function snapshot(dir: string) {
  return Object.fromEntries(
    entries(dir)
      .filter((f) => !/-(wal|shm)$/.test(f))
      .map((f) => [
        f,
        f.endsWith("/")
          ? null
          : f.endsWith(".sqlite")
            ? canonical(join(dir, f))
            : readFileSync(join(dir, f)).toString("hex"),
      ]),
  );
}

describe.skipIf(!esbuild)("P08j a deleted class's data, as workerd serve keeps it", () => {
  it("its directory stays as it was; none is made for a class never stored", async () => {
    const wd = temp("p08j-workerd-");
    const cb = temp("p08j-cellb-");
    const before = () => writeProject(dropConfig(false), DROP_WORKER);
    const after = () => writeProject(dropConfig(true), DROP_WORKER);
    expect(await onCellb(before(), cb, ["/K", "/G"])).toEqual(
      await onWorkerd(before(), wd, ["/K", "/G"]),
    );
    expect(snapshot(cb)).toEqual(snapshot(wd));
    const kept = snapshot(wd);
    expect(await onCellb(after(), cb, ["/K"])).toEqual(await onWorkerd(after(), wd, ["/K"]));
    expect(snapshot(wd)).toEqual(kept);
    expect(snapshot(cb)).toEqual(kept);
    // A directory that never held the class: none made.
    const wd2 = temp("p08j-workerd-");
    const cb2 = temp("p08j-cellb-");
    await onWorkerd(after(), wd2, ["/K"]);
    await onCellb(after(), cb2, ["/K"]);
    expect(entries(cb2)).toEqual(entries(wd2));
  }, 60_000);
});

// Facets of loaded code (a Worker Loader's class, run in its isolate) deleted: their files go as
// those of a facet of the project's own class do, with the facets beneath them. workerd serve's
// wrangler.jsonc has no `worker_loaders`, so it runs the same facets of the project's own class.
const LOADED_FACETS_CONFIG = { ...FACETS_CONFIG, worker_loaders: [{ binding: "LOADER" }] };
const LOADED_FACETS_WORKER = `import { DurableObject } from "cloudflare:workers";
const CODE = \`import { DurableObject } from "cloudflare:workers";
export class Box extends DurableObject {
  async bump(inner) {
    const n = ((await this.ctx.storage.get("n")) ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    if (inner) await this.ctx.facets.get(inner, () => ({ class: this.ctx.exports.Box })).bump();
    return n;
  }
}
export default {};\`;
export class Parent extends DurableObject {
  facet(name) {
    const cls = this.env.LOADER.get("box-v1", () => ({
      compatibilityDate: "2026-01-01",
      mainModule: "w.js",
      modules: { "w.js": CODE },
    })).getDurableObjectClass("Box");
    return this.ctx.facets.get(name, () => ({ class: cls }));
  }
  async fetch(request) {
    const [, op, name, inner] = new URL(request.url).pathname.split("/");
    if (op === "bump") return Response.json(await this.facet(name).bump(inner));
    await this.ctx.storage.put("seen", true);
    this.ctx.facets.delete(name);
    return Response.json("deleted");
  }
}
export default {
  fetch(request, env) {
    return env.P.getByName("p").fetch(request);
  },
};
`;

describe.skipIf(!esbuild)(
  "P08j facets of loaded code deleted as workerd serve deletes them",
  () => {
    it("the facet's files and its facets' go; the index keeps their numbers", async () => {
      const own = () => writeProject(FACETS_CONFIG, FACETS_WORKER);
      const loaded = () => writeProject(LOADED_FACETS_CONFIG, LOADED_FACETS_WORKER);
      const steps = ["/bump/a/b", "/bump/c", "/delete/a", "/bump/c", "/bump/a"];
      const { workerd } = await compare(own, steps, loaded);
      expect(workerd).toEqual(["1", "1", '"deleted"', "2", "1"]);
    }, 60_000);
  },
);

// Cron Triggers: each Worker's schedule is the `Schedule` object `idFromName(<name>)` of workerd's
// cron service, in `cron/Schedule/`: `name`, `at` (the next occurrence), `owed`, and its alarm in
// the namespace's metadata.sqlite (cli/project.rs `cron_services`, server/cron/cron.js).
const CRON_CONFIG = {
  name: "cron",
  main: "index.js",
  compatibility_date: "2026-01-01",
  triggers: { crons: ["* * * * *", "0 0 1 1 *"] },
};
const CRON_WORKER = `export default {
  fetch() { return new Response("ok"); },
  scheduled(controller) { console.log("cron", controller.cron); },
};
`;

describe.skipIf(!esbuild)("P08j cron triggers' schedules, as workerd serve keeps them", () => {
  it("the schedule's object and its alarm: the same files, byte for byte", async () => {
    // Both runs plan the same next minute.
    const second = new Date().getUTCSeconds();
    if (second > 45) await new Promise((r) => setTimeout(r, (61 - second) * 1000));
    const { wd } = await compare(() => writeProject(CRON_CONFIG, CRON_WORKER), ["/"]);
    expect(entries(wd).filter((f) => !/-(wal|shm)$/.test(f))).toEqual([
      "cache/",
      "cron/",
      "cron/Schedule/",
      expect.stringMatching(/^cron\/Schedule\/[0-9a-f]{64}\.sqlite$/),
      "cron/Schedule/metadata.sqlite",
    ]);
  }, 60_000);

  it("each continues the other's schedule", async () => {
    const data = temp("p08j-cron-");
    const project = () => writeProject(CRON_CONFIG, CRON_WORKER);
    await onCellb(project(), data, ["/"]);
    const db = (dir: string) => entries(dir).find((f) => /Schedule\/[0-9a-f]{64}\.sqlite$/.test(f));
    const at = () => {
      const s = new DatabaseSync(join(data, db(data) as string), { readOnly: true });
      const rows = s.prepare("SELECT key FROM _cf_KV ORDER BY key").all();
      s.close();
      return rows;
    };
    expect(at()).toEqual([{ key: "at" }, { key: "name" }, { key: "owed" }]);
    await onWorkerd(project(), data, ["/"]);
    await onCellb(project(), data, ["/"]);
    expect(entries(data).filter((f) => f.endsWith(".sqlite"))).toEqual([
      db(data),
      "cron/Schedule/metadata.sqlite",
    ]);
  }, 60_000);
});

// statewalker/statewalker-root#1220: a Workflow's instances in `workflows/`, by workerd's ids.
describe.skipIf(!esbuild)("P08j a Workflow's instances, as workerd serve keeps them", () => {
  const project = () =>
    writeProject(
      {
        name: "flows",
        main: "index.js",
        compatibility_date: "2026-01-01",
        workflows: [{ binding: "FLOW", name: "flow", class_name: "Flow" }],
      },
      `import { WorkflowEntrypoint } from "cloudflare:workers";
export class Flow extends WorkflowEntrypoint {
  async run(event, step) {
    await step.do("before", async () => 1);
    const { payload } = await step.waitForEvent("go", { type: "go", timeout: "1 hour" });
    return payload;
  }
}
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/start") await env.FLOW.create({ id: "job" });
    const job = await env.FLOW.get("job");
    if (path === "/go") await job.sendEvent({ type: "go", payload: "went" });
    const until = path === "/go" ? "complete" : "waiting";
    let status;
    for (let i = 0; i < 100; i++) {
      status = await job.status();
      if (status.status === until) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    return Response.json([status.status, status.output ?? null]);
  },
};`,
    );
  it("the same names, and each goes on with the other's instance", async () => {
    const [wd, cb] = [temp("p08j-workerd-"), temp("p08j-cellb-")];
    expect(await onWorkerd(project(), wd, ["/start"])).toEqual(['["waiting",null]']);
    expect(await onCellb(project(), cb, ["/start"])).toEqual(['["waiting",null]']);
    expect(entries(cb)).toEqual(entries(wd));
    expect(await onWorkerd(project(), cb, ["/go"])).toEqual(['["complete","went"]']);
    expect(await onCellb(project(), wd, ["/go"])).toEqual(['["complete","went"]']);
  });
});
