import { type ChildProcess, spawn } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
import { loadProject } from "../src/node.js";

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

/** Runs `paths` on both, each in a data directory of its own; compares the two directories. */
async function compare(project: () => string, paths: string[]) {
  const wd = temp("p08j-workerd-");
  const cb = temp("p08j-cellb-");
  const workerd = await onWorkerd(project(), wd, paths);
  const cellb = await onCellb(project(), cb, paths);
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

describe.skipIf(!esbuild)("P08j each reads the directory the other wrote", () => {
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
