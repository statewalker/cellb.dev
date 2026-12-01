import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { workerdActorIdFromName, workerdNamespaceHash } from "../src/bucket/workerd-format.js";
import {
  createCellRuntime,
  DurableObject,
  memoryObjectStore,
  type ObjectStore,
  type runInDurableObject,
  workerdBucket,
} from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";

class Notes extends DurableObject {
  add(text: string) {
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, text TEXT)",
    );
    this.ctx.storage.sql.exec("INSERT INTO notes (text) VALUES (?)", text);
    const n = ((this.ctx.storage.kv.get("n") as number | undefined) ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    return n;
  }
  dump() {
    return {
      n: this.ctx.storage.kv.get("n"),
      notes: this.ctx.storage.sql
        .exec("SELECT text FROM notes ORDER BY id")
        .toArray()
        .map((r) => (r as { text: string }).text),
    };
  }
}

type Stub = Parameters<typeof runInDurableObject>[0] & {
  add(t: string): Promise<number>;
  dump(): Promise<{ n: number; notes: string[] }>;
};
/** A node whose cells' SQLite files live in `dir` (persistent local copies) over `store`. */
const node = (store: ObjectStore, name: string, dir: string, compactAfter = 4) => {
  const bucket = workerdBucket(store, { scriptName: "s", node: name, compactAfter });
  const rt = createCellRuntime({
    worker: { Notes, default: {} },
    durableObjects: { NOTES: { className: "Notes" } },
    openSql: nodeSqliteOpener(dir, { pageCapture: true }),
    scriptName: "s",
    storage: bucket,
  });
  const ns = rt.env.NOTES as { getByName(n: string): Stub };
  return {
    bucket,
    stub: (n: string) => ns.getByName(n),
    stop: async () => {
      await rt.close();
      await bucket.close();
    },
  };
};
const prefixOf = async (name: string) =>
  `v1/do/${await workerdNamespaceHash("s-Notes")}/${await workerdActorIdFromName("s-Notes", name)}/`;
const files = async (store: ObjectStore, prefix: string) => {
  const keys = (await store.list(prefix)).map((k) => k.slice(prefix.length));
  return {
    snapshots: keys.filter((k) => k.startsWith("snapshot/")),
    logs: keys.filter((k) => k.startsWith("log/")),
  };
};

describe("P76 workerd format: a bounded bucket, persistent local copies", () => {
  it("compaction deletes what a snapshot covers; a new session prunes the older ones", async () => {
    const store = memoryObjectStore();
    const a = node(store, "aaaa", mkdtempSync(join(tmpdir(), "p76-")));
    for (let i = 1; i <= 10; i++) expect(await a.stub("ann").add(`note ${i}`)).toBe(i);
    await a.bucket.flush();
    const prefix = await prefixOf("ann");
    let f = await files(store, prefix);
    // Never more than the last snapshot and the batches after it (compactAfter = 4).
    expect(f.snapshots).toHaveLength(1);
    expect(f.logs.length).toBeLessThan(4);
    await a.stop();
    f = await files(store, prefix);
    // A clean stop folds the session into one snapshot.
    expect(f).toEqual({ snapshots: [expect.stringMatching(/^snapshot\/ze\//)], logs: [] });

    const b = node(store, "bbbb", mkdtempSync(join(tmpdir(), "p76-")));
    expect(await b.stub("ann").add("note 11")).toBe(11);
    await b.bucket.flush();
    f = await files(store, prefix);
    // Session 2 opened: session 1's files are gone.
    expect(f.snapshots.every((k) => k.startsWith("snapshot/zd/"))).toBe(true);
    expect(f.logs.every((k) => k.startsWith("log/zd/"))).toBe(true);
    expect((await b.stub("ann").dump()).notes).toHaveLength(11);
    await b.stop();
  });

  it("a node restarting on its own persistent copy continues from the bucket, not from it", async () => {
    const store = memoryObjectStore();
    const dirA = mkdtempSync(join(tmpdir(), "p76-a-"));
    const a = node(store, "aaaa", dirA);
    for (let i = 1; i <= 3; i++) await a.stub("bob").add(`a${i}`);
    await a.stop();
    // A's local SQLite file stays on disk, at n=3.
    expect(readdirSync(dirA).some((f) => f.startsWith("Notes_") && f.endsWith(".sqlite"))).toBe(
      true,
    );

    const b = node(store, "bbbb", mkdtempSync(join(tmpdir(), "p76-b-")));
    await b.stub("bob").add("b1");
    await b.stub("bob").add("b2");
    await b.stop();

    // A comes back with its now stale file: the bucket's state wins.
    const a2 = node(store, "aaaa", dirA);
    expect(await a2.stub("bob").dump()).toEqual({ n: 5, notes: ["a1", "a2", "a3", "b1", "b2"] });
    expect(await a2.stub("bob").add("a4")).toBe(6);
    await a2.stop();
  });

  it("a restore after compactions and pruning has every row", async () => {
    const store = memoryObjectStore();
    let n = 0;
    for (const name of ["aaaa", "bbbb", "cccc"]) {
      const x = node(store, name, mkdtempSync(join(tmpdir(), "p76-")), 3);
      for (let i = 0; i < 7; i++) await x.stub("cat").add(`${name}-${i}`);
      n += 7;
      await x.stop();
    }
    const d = node(store, "dddd", mkdtempSync(join(tmpdir(), "p76-")));
    const got = await d.stub("cat").dump();
    expect(got.n).toBe(n);
    expect(got.notes).toHaveLength(n);
    expect(got.notes.slice(0, 2)).toEqual(["aaaa-0", "aaaa-1"]);
    await d.stop();
    const f = await files(store, await prefixOf("cat"));
    expect(f).toEqual({ snapshots: [expect.any(String)], logs: [] });
  });
});
