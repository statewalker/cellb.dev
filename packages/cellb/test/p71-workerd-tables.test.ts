import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deserialize } from "node:v8";
import { describe, expect, it } from "vitest";
import { workerdActorIdFromName } from "../src/bucket/workerd-format.js";
import { createCellRuntime, DurableObject, runInDurableObject } from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";
import { FakeClock } from "./fake-clock.js";

class Counter extends DurableObject {
  static alarms: (string | undefined)[] = [];
  increment() {
    const n = ((this.ctx.storage.kv.get("n") as number | undefined) ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    return n;
  }
  async alarm() {
    Counter.alarms.push(this.ctx.id.name);
  }
}

type Stub = Parameters<typeof runInDurableObject>[0] & { increment(): Promise<number> };
interface Namespace {
  getByName(name: string): Stub;
  idFromName(name: string): { toString(): string };
  get(id: { toString(): string }): Stub;
}
const setup = (dir: string, clock = new FakeClock(Date.now())) => {
  const rt = createCellRuntime({
    worker: { Counter, default: {} },
    durableObjects: { COUNTER: { className: "Counter" } },
    openSql: nodeSqliteOpener(dir),
    scriptName: "b",
    format: "workerd",
    clock,
  });
  const ns = rt.env.COUNTER as Namespace;
  return { rt, clock, ns, stub: (n: string) => ns.getByName(n) };
};

const tables = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  const rows = db
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE name LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name",
    )
    .all() as { name: string; sql: string }[];
  return { db, rows };
};

describe("P71 objects in workerd's format", () => {
  it("are addressed by workerd's ids", async () => {
    const { rt, ns } = setup(mkdtempSync(join(tmpdir(), "p71-")));
    const id = ns.idFromName("alice").toString();
    expect(id).toBe(await workerdActorIdFromName("b-Counter", "alice"));
    expect(id).toBe("dca20044531f411dba123ded8d652bb04fb7f74fd67b2b347500a7eed153bf7f");
    await rt.close();
  });

  it("keep KV and the alarm in workerd's tables", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p71-"));
    const { rt, clock, stub } = setup(dir);
    expect(await stub("alice").increment()).toBe(1);
    expect(await stub("alice").increment()).toBe(2);
    const at = clock.now() + 60_000;
    await runInDurableObject(stub("alice"), async (_o, ctx) => {
      await ctx.storage.put({ a: 1, b: "two" });
      await ctx.storage.setAlarm(at);
      expect(await ctx.storage.getAlarm()).toBe(at);
      expect([...(await ctx.storage.list({ prefix: "" })).keys()]).toEqual(["a", "b", "n"]);
    });
    await rt.close();

    const file = readdirSync(dir, { recursive: true, encoding: "utf8" }).find((f) =>
      f.includes("dca20044"),
    );
    expect(file).toBeDefined();
    const { db, rows } = tables(join(dir, file as string));
    // workerd's statements (util/sqlite-kv.c++, util/sqlite-metadata.c++), no celld tables.
    expect(rows.map((r) => r.name)).toEqual(["_cf_KV", "_cf_METADATA"]);
    // Their text byte for byte, as a `workerd serve --data-dir` file holds it.
    expect(rows.map((r) => r.sql)).toEqual([
      "CREATE TABLE _cf_KV (\n        key TEXT PRIMARY KEY,\n        value BLOB\n      ) WITHOUT ROWID",
      "CREATE TABLE _cf_METADATA (\n        key INTEGER PRIMARY KEY,\n        value BLOB\n      )",
    ]);
    const kv = db.prepare("SELECT key, value FROM _cf_KV ORDER BY key").all() as {
      key: string;
      value: Uint8Array;
    }[];
    expect(kv.map((r) => [r.key, deserialize(Buffer.from(r.value))])).toEqual([
      ["a", 1],
      ["b", "two"],
      ["n", 2],
    ]);
    // The alarm: key 1, nanoseconds since the epoch, an INTEGER as workerd reads it.
    const alarm = db
      .prepare("SELECT typeof(value) t, CAST(value AS TEXT) v FROM _cf_METADATA WHERE key = 1")
      .get() as { t: string; v: string };
    expect(alarm).toEqual({ t: "integer", v: `${BigInt(at) * 1_000_000n}` });
    db.close();
  });

  it("fire a restored alarm with the object's name, and clear it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p71-"));
    const clock = new FakeClock(Date.now());
    const first = setup(dir, clock);
    await runInDurableObject(first.stub("bob"), async (_o, ctx) => {
      await ctx.storage.setAlarm(clock.now() + 1_000);
    });
    await first.rt.close();

    Counter.alarms = [];
    const second = setup(dir, clock);
    // Woken by id alone: the name comes back from the object's metadata.
    const id = second.ns.idFromName("bob");
    await runInDurableObject(second.ns.get(id), async () => {});
    await clock.advance(2_000);
    await second.rt.drain?.();
    expect(Counter.alarms).toEqual(["bob"]);
    await runInDurableObject(second.stub("bob"), async (_o, ctx) => {
      expect(await ctx.storage.getAlarm()).toBeNull();
    });
    await second.rt.close();
  });

  it("create workerd's tables on first use: a read creates none, KV only _cf_KV (#279)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p71-"));
    const { rt, stub } = setup(dir);
    const names = () => {
      const file = readdirSync(dir, { recursive: true, encoding: "utf8" }).find(
        (f) => f.endsWith(".sqlite") && !f.endsWith("metadata.sqlite"),
      );
      if (!file) return [];
      const { db, rows } = tables(join(dir, file));
      db.close();
      return rows.map((r) => r.name);
    };
    await runInDurableObject(stub("dave"), async (_o, ctx) => {
      // Reads of an object that has none of them: empty, and nothing written.
      expect(ctx.storage.kv.get("n")).toBeUndefined();
      expect([...ctx.storage.kv.list()]).toEqual([]);
      expect(await ctx.storage.getAlarm()).toBeNull();
      expect(ctx.storage.kv.delete("n")).toBe(false);
      await ctx.storage.deleteAlarm();
    });
    expect(names()).toEqual([]);
    await runInDurableObject(stub("dave"), async (_o, ctx) => {
      ctx.storage.kv.put("n", 1);
    });
    expect(names()).toEqual(["_cf_KV"]);
    await runInDurableObject(stub("dave"), async (_o, ctx) => {
      await ctx.storage.setAlarm(Date.now() + 60_000);
    });
    expect(names()).toEqual(["_cf_KV", "_cf_METADATA"]);
    await rt.close();
  });

  it("deleteAll() empties KV and drops the application's tables", async () => {
    const { rt, stub } = setup(mkdtempSync(join(tmpdir(), "p71-")));
    await runInDurableObject(stub("carol"), async (_o, ctx) => {
      ctx.storage.sql.exec("CREATE TABLE t (x)");
      ctx.storage.kv.put("k", 1);
      await ctx.storage.deleteAll();
      expect([...ctx.storage.kv.list()]).toEqual([]);
      expect(
        ctx.storage.sql.exec("SELECT count(*) c FROM sqlite_master WHERE name = 't'").one().c,
      ).toBe(0);
    });
    await rt.close();
  });

  it("keep getCurrentBookmark()'s counter in _cf_METADATA key 2, as workerd's local bookmarks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p71-"));
    let { rt, stub } = setup(dir);
    const marks: string[] = [];
    const take = () =>
      runInDurableObject(stub("alice"), async (_o, ctx) => {
        marks.push(await (ctx.storage as any).getCurrentBookmark());
      });
    await take();
    await take();
    await rt.close();
    ({ rt, stub } = setup(dir));
    await take();
    await rt.close();
    // workerd's ActorSqlite::getCurrentBookmark(): <hi>-<lo>-00000000-<32 zeros>
    const zeros = "0".repeat(32);
    expect(marks).toEqual([
      `00000000-00000000-00000000-${zeros}`,
      `00000000-00000001-00000000-${zeros}`,
      `00000000-00000002-00000000-${zeros}`,
    ]);
    const file = readdirSync(dir, { recursive: true, encoding: "utf8" }).find((f) =>
      f.includes("dca20044"),
    );
    const { db } = tables(join(dir, file as string));
    // As a `workerd serve --data-dir` run of the same calls leaves it: _cf_METADATA alone, key 2 an
    // INTEGER.
    expect(db.prepare("SELECT key, typeof(value) AS t, value FROM _cf_METADATA").all()).toEqual([
      { key: 2, t: "integer", value: 2 },
    ]);
    expect(db.prepare("SELECT name, sql FROM sqlite_master").all()).toEqual([
      {
        name: "_cf_METADATA",
        sql: "CREATE TABLE _cf_METADATA (\n        key INTEGER PRIMARY KEY,\n        value BLOB\n      )",
      },
    ]);
    db.close();
  });
});
