import { cpSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  replayObject,
  workerdActorIdFromName,
  workerdNamespaceHash,
} from "../src/bucket/workerd-format.js";
import {
  createCellRuntime,
  DurableObject,
  memoryObjectStore,
  type ObjectStore,
  type runInDurableObject,
  workerdBucket,
} from "../src/index.js";
import { nodeSqliteOpener, sqliteObjectStore } from "../src/node.js";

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
  /** Freed pages and a rewritten index: a VACUUM INTO image would lay this out otherwise. */
  fragment() {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS frag (id INTEGER PRIMARY KEY, v TEXT)");
    sql.exec("CREATE INDEX IF NOT EXISTS frag_v ON frag(v)");
    for (let i = 0; i < 300; i++)
      sql.exec("INSERT INTO frag (v) VALUES (?)", `value ${i} `.repeat(20));
    sql.exec("DELETE FROM frag WHERE id % 3 = 0");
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
  fragment(): Promise<void>;
  dump(): Promise<{ n: number; notes: string[] }>;
};
/** A node whose cells' SQLite files live in `dir` (persistent local copies) over `store`. */
const node = (store: ObjectStore, name: string, dir: string, compactAfter = 4) => {
  // The record of which local copies the bucket vouches for lives beside them.
  const localCopies = sqliteObjectStore(join(dir, "__cellb-copies.sqlite"));
  const bucket = workerdBucket(store, { scriptName: "s", node: name, compactAfter, localCopies });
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
    rt,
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

/** The object's database as a reader of the bucket rebuilds it: integrity and row count. */
async function fromBucket(store: ObjectStore, name: string) {
  const prefix = await prefixOf(name);
  const own = JSON.parse(new TextDecoder().decode((await store.get(`${prefix}leader.json`))?.body));
  const keys = (await store.list(prefix)).map((k) => k.slice(prefix.length));
  const state = await replayObject(
    own.epoch,
    async (k) => (await store.get(prefix + k))?.body,
    keys,
  );
  const file = join(mkdtempSync(join(tmpdir(), "p76-replay-")), "db.sqlite");
  writeFileSync(file, state.databases.get("db") ?? new Uint8Array());
  const db = new DatabaseSync(file);
  try {
    return {
      integrity: db.prepare("PRAGMA integrity_check").get()?.integrity_check,
      rows: db.prepare("SELECT count(*) AS c FROM frag").get()?.c,
    };
  } finally {
    db.close();
  }
}

describe("P76 workerd format: a bounded bucket, persistent local copies", () => {
  it("a backup folds the real file into the log, not a VACUUM INTO image: replays stay sound", async () => {
    const store = memoryObjectStore();
    const a = node(store, "aaaa", mkdtempSync(join(tmpdir(), "p76-")), 1000);
    await a.stub("fay").fragment();
    await a.stub("fay").add("one");
    await a.rt.backupNow(); // what the runtime's interval backup does
    await a.stub("fay").add("two");
    await a.stub("fay").add("three");
    await a.bucket.flush();
    expect(await fromBucket(store, "fay")).toEqual({ integrity: "ok", rows: 200 });
    await a.stop();
  });

  it("a kept local copy opens the session page for page: later frames replay onto it", async () => {
    const store = memoryObjectStore();
    const dir = mkdtempSync(join(tmpdir(), "p76-"));
    const a = node(store, "aaaa", dir, 1000);
    await a.stub("gil").fragment();
    await a.stub("gil").add("one");
    await a.stop();
    const b = node(store, "aaaa", dir, 1000); // the same node again: its copy is kept
    await b.stub("gil").add("two");
    await b.stub("gil").add("three");
    await b.bucket.flush();
    expect(await fromBucket(store, "gil")).toEqual({ integrity: "ok", rows: 200 });
    await b.stop();
  });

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
    expect(
      readdirSync(dirA, { recursive: true, encoding: "utf8" }).some(
        (f) => /-Notes\/[0-9a-f]{64}\.sqlite$/.test(f), // workerd serve's place
      ),
    ).toBe(true);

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

  it("a restart keeps the node's own copy when nobody wrote since, without a download", async () => {
    const store = counting(memoryObjectStore());
    const dir = mkdtempSync(join(tmpdir(), "p76-keep-"));
    const a = node(store, "aaaa", dir);
    for (let i = 1; i <= 6; i++) await a.stub("dan").add(`d${i}`);
    await a.stop();

    store.reads.length = 0;
    const a2 = node(store, "aaaa", dir);
    expect(await a2.stub("dan").dump()).toEqual({
      n: 6,
      notes: ["d1", "d2", "d3", "d4", "d5", "d6"],
    });
    // Its copy was current: no snapshot or batch of the object was read from the bucket.
    expect(store.reads.filter((k) => /\/(snapshot|log)\//.test(k))).toEqual([]);
    expect(await a2.stub("dan").add("d7")).toBe(7);
    await a2.stop();

    // The new session's snapshot (uploaded from the copy) restores elsewhere as well.
    const b = node(store, "bbbb", mkdtempSync(join(tmpdir(), "p76-")));
    expect((await b.stub("dan").dump()).notes).toHaveLength(7);
    await b.stop();
  });

  it("a crash leaves no record: the next open restores from the bucket", async () => {
    const store = counting(memoryObjectStore());
    const dir = mkdtempSync(join(tmpdir(), "p76-crash-"));
    const a = node(store, "aaaa", dir);
    await a.stub("eve").add("e1");
    await a.stop();
    const a2 = node(store, "aaaa", dir, 1_000);
    expect(await a2.stub("eve").add("e2")).toBe(2); // opens from its copy, deletes the record
    // A crash: the process dies holding the object. Its files as the crash leaves them (a copy
    // taken while it runs, as SQLite's WAL makes them consistent); then the node restarts there.
    await a2.bucket.flush();
    const after = mkdtempSync(join(tmpdir(), "p76-crashed-"));
    cpSync(dir, after, { recursive: true });
    await a2.bucket.close(); // its lease ends: the node is dead to the others

    // It restarts as a new instance (workerd's ids are new each start) on the files it left.
    store.reads.length = 0;
    const a3 = node(store, "aaa3", after);
    // leader.json still names the dead instance: the next epoch recovers its session from the bucket.
    expect(await a3.stub("eve").dump()).toEqual({ n: 2, notes: ["e1", "e2"] });
    expect(store.reads.some((k) => /\/(snapshot|log)\//.test(k))).toBe(true);
    await a3.stop();
    await a2.stop(); // its lease lapsed: it writes nothing
  });
});

/** A store that records the keys read from it. */
function counting(inner: ObjectStore): ObjectStore & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    get: (k) => {
      reads.push(k);
      return inner.get(k);
    },
    put: (k, b, c, a) => inner.put(k, b, c, a),
    list: (p) => inner.list(p),
    delete: (k) => inner.delete(k),
  };
}

describe("P76 a cluster node's data directory, as `workerd serve --cluster-addr` lays it out", () => {
  it("its objects in do/<uniqueKey>/, the namespace marked `.cluster`, its alarms beside them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p76-do-"));
    const a = node(memoryObjectStore(), "aaaa", dir);
    await a.stub("ann").add("x");
    await a.stop();
    const listed = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(
      (f) => !/-(wal|shm|journal)$/.test(f) && f !== "__cellb-copies.sqlite",
    );
    const id = await workerdActorIdFromName("s-Notes", "ann");
    expect(listed.sort()).toEqual(
      [
        "do",
        "do/s-Notes",
        "do/s-Notes/.cluster",
        `do/s-Notes/${id}.sqlite`,
        "do/s-Notes/metadata.sqlite",
      ].sort(),
    );
  });
});
