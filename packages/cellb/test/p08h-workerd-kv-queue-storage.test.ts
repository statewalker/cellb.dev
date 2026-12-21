import { type ChildProcess, spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import workerdBinary from "workerd";
import { loadProject } from "../src/project/node-load.js";

// KV and Queues store what `workerd serve --data-dir` stores, where it stores it: the same
// requests (test/fixtures/workerd-storage) run on workerd serve and on CellB, each on a data
// directory of its own, and what each left under `kv/` and `queues/` is compared. SQLite files
// are compared by their schema (sqlite_master, in order), pragmas and rows, since their bytes
// vary with page layout; blob files byte for byte. Values that are random or the clock's
// (message ids, blob names, times) are normalized, their relations kept (a message's delay, the
// blob a row names). And CellB reads back what workerd serve stored as workerd serve does.

const fixture = join(__dirname, "fixtures/workerd-storage");
const bin =
  typeof workerdBinary === "string"
    ? workerdBinary
    : (workerdBinary as unknown as { default: string }).default;
const esbuild = createRequire(import.meta.url).resolve("esbuild/bin/esbuild");
const STEPS = ["/kv", "/queue", "/read"];

const freePort = () =>
  new Promise<number>((res) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => res(port));
    });
  });

/** Runs STEPS on `workerd serve --data-dir <data>`; their answers. */
async function onWorkerd(data: string): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "p08h-workerd-"));
  cpSync(fixture, dir, { recursive: true });
  const port = await freePort();
  const proc: ChildProcess = spawn(
    bin,
    [
      "serve",
      "--experimental",
      "wrangler.jsonc",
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
  try {
    await new Promise<void>((res, rej) => {
      const on = (b: Buffer) => {
        output += b;
        if (output.includes("Listening on")) res();
      };
      proc.stdout?.on("data", on);
      proc.stderr?.on("data", on);
      proc.on("exit", (c) => rej(new Error(`workerd exited (${c}): ${output}`)));
    });
    const answers = [];
    for (const step of STEPS)
      answers.push(await (await fetch(`http://127.0.0.1:${port}${step}`)).text());
    return answers;
  } finally {
    proc.removeAllListeners("exit");
    proc.kill("SIGINT");
    await new Promise((r) => proc.once("exit", r));
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs `steps` on CellB with `data` as its data directory; their answers. */
async function onCellb(data: string, steps = STEPS): Promise<string[]> {
  const project = await loadProject(fixture, { data });
  try {
    const answers = [];
    for (const step of steps)
      answers.push(await (await project.fetch(new Request(`http://x${step}`))).text());
    return answers;
  } finally {
    await project.close();
  }
}

/** Every file under `dir`, relative, sorted, without SQLite's WAL and shared-memory files. */
function files(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory() ? files(join(dir, e.name), base) : [relative(base, join(dir, e.name))],
    )
    .filter((f) => !/-(wal|shm|journal)$/.test(f))
    .sort();
}

const BLOB = /\/b\/[0-9a-f]{64}/g;
const hex = (v: Uint8Array) => Buffer.from(v).toString("hex");

/** A row's values, those that are random or the clock's normalized. */
function normalize(table: string, row: Record<string, unknown>, file: string) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (v instanceof Uint8Array) out[k] = hex(v);
    else if (typeof v === "bigint") out[k] = String(v);
    else if (typeof v === "string") out[k] = v.replace(BLOB, "/b/<blob>");
    else out[k] = v;
  }
  if (table === "_cf_METADATA" && out.key === "1") out.value = "<alarm>";
  if (table === "_cf_ALARM") out.scheduled_time = "<alarm>";
  if (table === "garbage") out.due = "<time>";
  if (table === "messages") {
    out.id = /^[0-9a-f]{32}$/.test(String(out.id)) ? "<id>" : out.id;
    out.delay = Number(out.visible_at) - Number(out.timestamp);
    out.timestamp = "<time>";
    out.visible_at = "<time>";
  }
  return { file, table, ...out };
}

/** What a data directory holds under `kv/` and `queues/`, normalized. */
function stored(data: string) {
  const listed = files(data).filter((f) => /^(kv|queues)\//.test(f));
  const blobs: string[] = [];
  const databases: unknown[] = [];
  for (const f of listed) {
    if (!f.endsWith(".sqlite")) {
      blobs.push(
        `${f.replace(BLOB, "/b/<blob>")} ${readFileSync(join(data, f)).toString("base64")}`,
      );
      continue;
    }
    const db = new DatabaseSync(join(data, f), { readOnly: true });
    try {
      const pragma = (p: string) => Object.values(db.prepare(`PRAGMA ${p}`).get() ?? {})[0];
      const schema = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master").all();
      const rows: unknown[] = [];
      for (const { name } of db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()) {
        const s = db.prepare(`SELECT * FROM "${name}"`);
        s.setReadBigInts(true);
        for (const r of s.all())
          rows.push(normalize(String(name), r as Record<string, unknown>, f));
      }
      databases.push({
        file: f,
        pageSize: pragma("page_size"),
        journal: pragma("journal_mode"),
        userVersion: pragma("user_version"),
        schema,
        rows,
      });
    } finally {
      db.close();
    }
  }
  return { files: listed.map((f) => f.replace(BLOB, "/b/<blob>")), blobs: blobs.sort(), databases };
}

describe("P08h KV and Queues store as workerd serve stores", () => {
  const workerdData = mkdtempSync(join(tmpdir(), "p08h-workerd-data-"));
  const cellbData = mkdtempSync(join(tmpdir(), "p08h-cellb-data-"));
  let workerdAnswers: string[] = [];
  let cellbAnswers: string[] = [];
  beforeAll(async () => {
    workerdAnswers = await onWorkerd(workerdData);
    cellbAnswers = await onCellb(cellbData);
  }, 60_000);
  afterAll(() => {
    rmSync(workerdData, { recursive: true, force: true });
    rmSync(cellbData, { recursive: true, force: true });
  });

  it("answers alike", () => {
    expect(cellbAnswers[0]).toBe(workerdAnswers[0]);
    const metrics = (s: string) => {
      const { oldestMessageTimestamp, ...rest } = JSON.parse(s);
      return { ...rest, oldest: typeof oldestMessageTimestamp };
    };
    expect(metrics(cellbAnswers[1])).toEqual(metrics(workerdAnswers[1]));
    expect(cellbAnswers[2]).toBe(workerdAnswers[2]);
  });

  it("reads what workerd serve stored, as workerd serve reads it", async () => {
    const copy = mkdtempSync(join(tmpdir(), "p08h-copy-"));
    try {
      cpSync(workerdData, copy, { recursive: true });
      expect(await onCellb(copy, ["/read"])).toEqual([workerdAnswers[2]]);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  it("writes the same files, at the same paths", () => {
    const w = stored(workerdData);
    expect(w.files.length).toBeGreaterThan(0);
    expect(stored(cellbData).files).toEqual(w.files);
  });

  it("writes the same blobs, byte for byte", () => {
    const w = stored(workerdData);
    expect(w.blobs.length).toBeGreaterThan(0);
    expect(stored(cellbData).blobs).toEqual(w.blobs);
  });

  it("writes the same SQLite schemas and rows", () => {
    const w = stored(workerdData);
    const c = stored(cellbData);
    for (const db of w.databases as { file: string }[])
      expect(c.databases.find((d) => (d as { file: string }).file === db.file)).toEqual(db);
    expect(c.databases.length).toBe(w.databases.length);
  });
});
