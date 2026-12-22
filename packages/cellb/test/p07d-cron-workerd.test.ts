import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterEach, describe, expect, it } from "vitest";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";
import { deserialize } from "../src/v8/serialize.js";
import { FakeClock } from "./fake-clock.js";

// Cron Triggers in workerd's format run on workerd's own cron service (vendor/workerd-services/
// cron.js, statewalker/cellb.dev#274): the Worker's schedule is the `Schedule` object
// `idFromName(<name>)` in `cron/Schedule/`, its alarm the next occurrence; `name`, `at`, `owed`
// and `fired` in its storage. The state CellB's earlier scheduler kept (`__cellb_cron.sqlite`)
// moves in on first open. p08j compares the files with workerd serve's.

const running: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const r of running.splice(0)) await r.close();
});

const WORKER = `const runs = [];
export default {
  scheduled(controller, env, ctx) {
    runs.push({ cron: controller.cron, at: new Date(controller.scheduledTime).toISOString() });
    if (globalThis.failCron) throw new Error("refused");
  },
  fetch() { return Response.json(runs); },
};`;

async function start(data: string, clock: FakeClock, crons = ["* * * * *"]) {
  const dir = mkdtempSync(join(tmpdir(), "cellb-cron-"));
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "w",
      main: "index.js",
      compatibility_date: "2026-01-01",
      triggers: { crons },
    }),
  );
  writeFileSync(join(dir, "index.js"), WORKER);
  const { runtime, unsupported } = await loadNodeProject(dir, {
    openSql: nodeSqliteOpener(data),
    files: new MemFilesApi(),
    format: "workerd",
    clock,
  });
  expect(unsupported.filter((u) => !u.startsWith("compatibility_date:"))).toEqual([]);
  running.push(runtime);
  return runtime;
}
/**
 * Lets the clock's due timers run until `holds()`: an alarm's work (the Schedule object, the
 * Worker's handler, the next alarm) completes on the data directory's I/O, so a test that moves
 * the clock on before it completes would plan the next alarm from the later time.
 */
const until = async (clock: FakeClock, holds: () => boolean, what: string) => {
  for (const end = Date.now() + 10_000; Date.now() < end; ) {
    await clock.advance(0);
    if (holds()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`still waiting for ${what}`);
};
const runs = async (rt: { fetch(r: Request): Promise<Response> }) =>
  (await rt.fetch(new Request("http://w/"))).json();

/** The Schedule object's file and what its storage holds. */
function schedule(data: string) {
  const dir = join(data, "cron", "Schedule");
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".sqlite")) : [];
  const object = files.find((f) => f !== "metadata.sqlite");
  if (!object) return { files };
  const db = new DatabaseSync(join(dir, object), { readOnly: true });
  const kv = Object.fromEntries(
    db
      .prepare("SELECT key, value FROM _cf_KV")
      .all()
      .map((r) => [r.key, deserialize(r.value as Uint8Array)]),
  );
  db.close();
  const meta = new DatabaseSync(join(dir, "metadata.sqlite"), { readOnly: true });
  const rows = meta.prepare("SELECT actor_name, scheduled_time FROM _cf_ALARM");
  rows.setReadBigInts(true);
  const alarm = rows.all();
  meta.close();
  return { files: files.sort(), kv, alarm };
}

describe("P07d cron triggers on workerd's cron service (workerd's format)", () => {
  it("arms the Worker's schedule at start; each occurrence runs, `fired` recorded", async () => {
    const data = mkdtempSync(join(tmpdir(), "cellb-cron-data-"));
    const clock = new FakeClock(Date.parse("2026-01-01T00:00:30Z"));
    const rt = await start(data, clock);
    const isArmed = () => {
      const s = schedule(data);
      return s.alarm?.length === 1 && s.kv?.at !== undefined;
    };
    await until(clock, isArmed, "the schedule's alarm and entries");
    const armed = schedule(data);
    expect(armed.kv).toEqual({ name: "w", at: Date.parse("2026-01-01T00:01:00Z"), owed: null });
    expect(armed.alarm).toEqual([
      { actor_name: "w", scheduled_time: BigInt(Date.parse("2026-01-01T00:01:00Z")) * 1_000_000n },
    ]);
    await clock.advance(60_000);
    await until(clock, () => schedule(data).kv?.fired !== undefined, "the occurrence's end");
    expect(await runs(rt)).toEqual([{ cron: "* * * * *", at: "2026-01-01T00:01:00.000Z" }]);
    expect(schedule(data).kv).toEqual({
      name: "w",
      at: Date.parse("2026-01-01T00:02:00Z"),
      owed: null,
      fired: Date.parse("2026-01-01T00:01:00Z"),
    });
  });

  it("a failed occurrence is retried 2 s later, doubling, the occurrence owed", async () => {
    const data = mkdtempSync(join(tmpdir(), "cellb-cron-data-"));
    const clock = new FakeClock(Date.parse("2026-01-01T00:00:30Z"));
    const rt = await start(data, clock, ["0 * * * *"]);
    (globalThis as { failCron?: boolean }).failCron = true;
    const retries = () => (schedule(data).kv?.owed as { retry?: number } | null)?.retry ?? 0;
    try {
      await until(clock, () => schedule(data).alarm?.length === 1, "the schedule's alarm");
      await clock.advance(30_000 + 59 * 60_000); // 01:00:00
      await until(clock, () => retries() === 1, "the first failure");
      await clock.advance(2_000);
      await until(clock, () => retries() === 2, "the first retry");
      expect(await runs(rt)).toHaveLength(2);
      await clock.advance(4_000);
      await until(clock, () => retries() === 3, "the second retry");
      const at = "2026-01-01T01:00:00.000Z";
      expect(await runs(rt)).toEqual([
        { cron: "0 * * * *", at },
        { cron: "0 * * * *", at },
        { cron: "0 * * * *", at },
      ]);
      expect(schedule(data).kv?.owed).toEqual({
        occurrence: Date.parse(at),
        due: ["0 * * * *"],
        retry: 3,
      });
    } finally {
      delete (globalThis as { failCron?: boolean }).failCron;
    }
  });

  it("moves in CellB's earlier state: the missed occurrence runs once, the file goes", async () => {
    const data = mkdtempSync(join(tmpdir(), "cellb-cron-data-"));
    const old = new DatabaseSync(join(data, "__cellb_cron.sqlite"));
    old.exec(
      "CREATE TABLE cron_state (expression TEXT PRIMARY KEY, scheduled_time INTEGER);" +
        `INSERT INTO cron_state VALUES ('* * * * *', ${Date.parse("2026-01-01T00:00:00Z")});`,
    );
    old.close();
    const clock = new FakeClock(Date.parse("2026-01-01T00:10:30Z"));
    const rt = await start(data, clock);
    // The move writes the old state's last occurrence (00:00) as `fired` before 00:01 runs.
    const missed = Date.parse("2026-01-01T00:01:00Z");
    await until(clock, () => schedule(data).kv?.fired === missed, "the missed occurrence's end");
    // The alarm workerd's schedule would have armed after 00:00 ran: due, so it runs now.
    expect(await runs(rt)).toEqual([{ cron: "* * * * *", at: "2026-01-01T00:01:00.000Z" }]);
    expect(readdirSync(data).filter((f) => f.startsWith("__cellb"))).toEqual([]);
    expect(schedule(data).kv).toEqual({
      name: "w",
      at: Date.parse("2026-01-01T00:11:00Z"),
      owed: null,
      fired: Date.parse("2026-01-01T00:01:00Z"),
    });
    await clock.advance(30_000);
    expect((await runs(rt)).map((r: { at: string }) => r.at)).toEqual([
      "2026-01-01T00:01:00.000Z",
      "2026-01-01T00:11:00.000Z",
    ]);
  });

  it("a restart plans from the last occurrence that ran", async () => {
    const data = mkdtempSync(join(tmpdir(), "cellb-cron-data-"));
    const clock = new FakeClock(Date.parse("2026-01-01T00:00:30Z"));
    const first = await start(data, clock);
    await until(clock, () => schedule(data).alarm?.length === 1, "the schedule's alarm");
    await clock.advance(60_000);
    await until(clock, () => schedule(data).kv?.fired !== undefined, "the first occurrence's end");
    expect(await runs(first)).toHaveLength(1);
    await running.splice(0)[0].close();
    clock.t = Date.parse("2026-01-01T00:05:30Z");
    const second = await start(data, clock);
    const past = Date.parse("2026-01-01T00:02:00Z");
    await until(clock, () => schedule(data).kv?.fired === past, "the past occurrence's end");
    // The alarm armed for 00:02 is past: it runs once, then the next is 00:06.
    expect(await runs(second)).toEqual([{ cron: "* * * * *", at: "2026-01-01T00:02:00.000Z" }]);
    expect(schedule(data).kv?.at).toBe(Date.parse("2026-01-01T00:06:00Z"));
  });
});
