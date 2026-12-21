import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  decodeSnapshot,
  encodeSnapshot,
  gzip,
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
import { nodeSqliteOpener } from "../src/node.js";

// Ported from workerd's cluster tests (server/cluster/{owner,ownership,registry,alarms}-test.rs):
// what CellB's workerd-format bucket must do in the same cases (statewalker/cellb.dev#269).

class Notes extends DurableObject {
  add(text: string) {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS notes (text TEXT)");
    this.ctx.storage.sql.exec("INSERT INTO notes VALUES (?)", text);
    return this.ctx.storage.sql.exec("SELECT count(*) AS c FROM notes").one().c as number;
  }
  notes() {
    return this.ctx.storage.sql
      .exec("SELECT text FROM notes")
      .toArray()
      .map((r) => (r as { text: string }).text);
  }
  async arm(at: number) {
    await this.ctx.storage.setAlarm(at);
  }
  async alarm() {}
}
type Stub = Parameters<typeof runInDurableObject>[0] & {
  add(t: string): Promise<number>;
  notes(): Promise<string[]>;
  arm(at: number): Promise<void>;
};

/** A store whose next puts matching `fail` throw: before writing, or after (`landed`). */
function flaky(inner: ObjectStore) {
  const rules: { match: RegExp; landed: boolean; times: number }[] = [];
  const store: ObjectStore = {
    get: (k) => inner.get(k),
    list: (p) => inner.list(p),
    delete: (k) => inner.delete(k),
    async put(k, b, c, a) {
      const r = rules.find((x) => x.times > 0 && x.match.test(k));
      if (!r) return inner.put(k, b, c, a);
      r.times--;
      if (r.landed) await inner.put(k, b, c, a);
      throw new Error(`injected failure of ${k}`);
    },
  };
  return {
    store,
    fail: (match: RegExp, landed = false, times = 1) => rules.push({ match, landed, times }),
  };
}

const node = (
  store: ObjectStore,
  name: string,
  o: { leaseTtlMs?: number; now?: () => number; compactAfter?: number } = {},
) => {
  const bucket = workerdBucket(store, { scriptName: "s", node: name, ...o });
  const rt = createCellRuntime({
    worker: { Notes, default: {} },
    durableObjects: { NOTES: { className: "Notes" } },
    openSql: nodeSqliteOpener(mkdtempSync(join(tmpdir(), "p77-")), { pageCapture: true }),
    scriptName: "s",
    storage: bucket,
    wakePollMs: 60_000,
  });
  const ns = rt.env.NOTES as { getByName(n: string): Stub };
  return {
    rt,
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
const json = async (store: ObjectStore, key: string) =>
  JSON.parse(new TextDecoder().decode((await store.get(key))?.body));

describe("P77 workerd's ownership and log rules", () => {
  it("a batch that failed to upload goes again with the next one: nothing is lost", async () => {
    const f = flaky(memoryObjectStore());
    const a = node(f.store, "aaaa");
    expect(await a.stub("ann").add("one")).toBe(1);
    f.fail(/\/log\//);
    await expect(a.stub("ann").add("two")).rejects.toThrow();
    expect(await a.stub("ann").add("three")).toBe(3);
    await a.stop();
    const b = node(f.store, "bbbb");
    expect(await b.stub("ann").notes()).toEqual(["one", "two", "three"]);
    await b.stop();
  });

  it("a compaction that fails after its batch is in the bucket does not fail the commit", async () => {
    const f = flaky(memoryObjectStore());
    const a = node(f.store, "aaaa", { compactAfter: 1 });
    expect(await a.stub("ada").add("one")).toBe(1);
    f.fail(/\/snapshot\//, false, 3); // every compaction's snapshot upload, for a while
    expect(await a.stub("ada").add("two")).toBe(2);
    expect(await a.stub("ada").add("three")).toBe(3);
    await a.stop();
    const b = node(f.store, "bbbb");
    expect(await b.stub("ada").notes()).toEqual(["one", "two", "three"]);
    await b.stop();
  });

  it("advertising an address while the first lease write is on its way: one record, no error", async () => {
    // Answers come back late, as from S3: a write lands before its caller hears of it.
    const inner = memoryObjectStore();
    const late = () => new Promise((r) => setTimeout(r, 20));
    const store: ObjectStore = {
      get: (k) => inner.get(k),
      list: (p) => inner.list(p),
      delete: (k) => inner.delete(k),
      async put(k, b, c, a) {
        try {
          const etag = await inner.put(k, b, c, a);
          await late();
          return etag;
        } catch (e) {
          await late();
          throw e;
        }
      },
    };
    const a = node(store, "aaaa");
    const first = a.stub("ann").add("one"); // the first claim writes the node record
    await new Promise((r) => setTimeout(r, 5));
    await a.bucket.advertise("10.0.0.1:7000");
    expect(await first).toBe(1);
    expect((await json(inner, "v1/nodes/aaaa.json")).address).toBe("10.0.0.1:7000");
    await a.stop();
  });

  it("an object whose last frames cannot be uploaded is not handed over", async () => {
    const f = flaky(memoryObjectStore());
    const a = node(f.store, "aaaa");
    await a.stub("bea").add("one");
    f.fail(/\/log\//, false, 100);
    await expect(a.stub("bea").add("two")).rejects.toThrow();
    await a.stop();
    // Still named by aaaa: a node that can reach its record waits out its lease, as after a
    // crash, rather than taking an object whose acknowledged writes may be missing.
    expect((await json(f.store, `${await prefixOf("bea")}leader.json`)).node).toBe("aaaa");
  });

  it("a renewal that landed although its answer failed does not fence the node", async () => {
    const f = flaky(memoryObjectStore());
    const a = node(f.store, "aaaa", { leaseTtlMs: 900 });
    await a.stub("cid").add("one");
    f.fail(/\/nodes\/aaaa\.json$/, true);
    await new Promise((r) => setTimeout(r, 700)); // past a renewal (every ttl/3)
    expect(await a.stub("cid").add("two")).toBe(2);
    await a.stop();
  });

  it("a record rewritten by another instance fences the node: no write, no claim", async () => {
    const store = memoryObjectStore();
    const a = node(store, "aaaa", { leaseTtlMs: 900 });
    await a.stub("dee").add("one");
    const rec = await json(store, "v1/nodes/aaaa.json");
    await store.put(
      "v1/nodes/aaaa.json",
      new TextEncoder().encode(
        JSON.stringify({ ...rec, instance: 1, expires_ms: Date.now() + 60_000 }),
      ),
    );
    await new Promise((r) => setTimeout(r, 700));
    await expect(a.stub("dee").add("two")).rejects.toThrow();
    await expect(a.stub("eli").add("one")).rejects.toThrow();
    await a.rt.close();
  });

  it("concurrent claims of one object: exactly one node opens it", async () => {
    const store = memoryObjectStore();
    const a = node(store, "aaaa");
    const b = node(store, "bbbb");
    const results = await Promise.allSettled([a.stub("fay").add("a"), b.stub("fay").add("b")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await a.stop();
    await b.stop();
  });

  it("a takeover after a crashed claim recovers the last session that opened", async () => {
    const store = memoryObjectStore();
    const a = node(store, "aaaa");
    await a.stub("gus").add("one");
    await a.stub("gus").add("two");
    await a.stop(); // leader.json {node: "", epoch: 1, from: 1}
    const prefix = await prefixOf("gus");
    // A claim by a node that died before its session opened: epoch 2, still recovering 1.
    await store.put(
      `${prefix}leader.json`,
      new TextEncoder().encode(
        JSON.stringify({ node: "ffffffffffffffffffffffffffffffff", epoch: 2, from: 1 }),
      ),
    );
    const b = node(store, "bbbb");
    expect(await b.stub("gus").notes()).toEqual(["one", "two"]);
    await b.bucket.flush();
    expect(await json(store, `${prefix}leader.json`)).toEqual({ node: "bbbb", epoch: 3, from: 3 });
    await b.stop();
  });

  it("an object a cellb <= 0.22 bucket recorded in own.json keeps its data and fences the old node", async () => {
    const store = memoryObjectStore();
    const a = node(store, "aaaa");
    await a.stub("ola").add("one");
    await a.stub("ola").add("two");
    await a.stop();
    const prefix = await prefixOf("ola");
    // What workerd 1.20261129 and cellb 0.17-0.22 left: the same record under own.json.
    const old = await json(store, `${prefix}leader.json`);
    await store.put(`${prefix}own.json`, new TextEncoder().encode(JSON.stringify(old)));
    await store.delete(`${prefix}leader.json`);
    const b = node(store, "bbbb");
    expect(await b.stub("ola").notes()).toEqual(["one", "two"]);
    await b.bucket.flush();
    const leader = await json(store, `${prefix}leader.json`);
    expect(leader.node).toBe("bbbb");
    expect(leader.epoch).toBeGreaterThan(old.epoch);
    // An old node reading own.json sees it has been taken over.
    expect((await json(store, `${prefix}own.json`)).epoch).toBeGreaterThan(old.epoch);
    await b.stop();
  });

  it("an object a live node holds through own.json is not taken", async () => {
    const store = memoryObjectStore();
    const t = Date.now();
    const prefix = await prefixOf("pia");
    await store.put(
      `${prefix}own.json`,
      new TextEncoder().encode(JSON.stringify({ node: "cccc", epoch: 3, from: 2 })),
    );
    await store.put(
      "v1/nodes/cccc.json",
      new TextEncoder().encode(
        JSON.stringify({
          node: "cccc",
          address: "x:1",
          expires_ms: t + 600_000,
          instance: 1,
          draining: false,
          write: 1,
        }),
      ),
    );
    const b = node(store, "bbbb", { now: () => t });
    await expect(b.stub("pia").add("x")).rejects.toThrow();
    expect(await store.get(`${prefix}leader.json`)).toBeUndefined();
    await b.stop();
  });

  it("a superseded owner's commit is not acknowledged", async () => {
    const store = memoryObjectStore();
    const a = node(store, "aaaa");
    await a.stub("hal").add("one");
    const key = `${await prefixOf("hal")}leader.json`;
    const own = await json(store, key);
    await store.put(
      key,
      new TextEncoder().encode(JSON.stringify({ ...own, node: "bbbb", epoch: own.epoch + 1 })),
    );
    await expect(a.stub("hal").add("two")).rejects.toThrow(/taken over|reset|lost/i);
    await a.rt.close();
  });

  it("an alarm due for an object another live node owns is dropped after a lease's grace", async () => {
    const store = memoryObjectStore();
    let t = Date.now();
    const a = node(store, "aaaa", { now: () => t, leaseTtlMs: 10_000 });
    // A minute out: due only on the test's clock, never on the runtime's real timer.
    await a.stub("ivy").arm(t + 60_000);
    await a.bucket.flush();
    // Another node owns it now, alive.
    const prefix = await prefixOf("ivy");
    const own = await json(store, `${prefix}leader.json`);
    await store.put(
      `${prefix}leader.json`,
      new TextEncoder().encode(JSON.stringify({ ...own, node: "cccc", epoch: own.epoch + 1 })),
    );
    await store.put(
      "v1/nodes/cccc.json",
      new TextEncoder().encode(
        JSON.stringify({
          node: "cccc",
          address: "x:1",
          expires_ms: t + 600_000,
          instance: 1,
          draining: false,
          write: 1,
        }),
      ),
    );
    const entries = () => store.list("v1/alarms/aaaa/");
    t += 60_100;
    await a.bucket.durability?.wakes?.(["Notes"]);
    expect(await entries()).toHaveLength(1); // first seen elsewhere: kept
    t += 11_000;
    await a.bucket.durability?.wakes?.(["Notes"]);
    expect(await entries()).toEqual([]); // past the grace: gone
    await a.rt.close();
  });

  it("a truncated snapshot fails to decode", async () => {
    const full = await encodeSnapshot({
      session: 1,
      frame: 0,
      lanes: [{ name: "db", bytes: new Uint8Array(4096).fill(1) }],
    });
    const { gunzip } = await import("../src/bucket/workerd-format.js");
    const raw = await gunzip(full);
    await expect(decodeSnapshot(await gzip(raw.subarray(0, raw.length - 100)))).rejects.toThrow(
      /truncated/,
    );
  });
});
