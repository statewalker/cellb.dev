import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deserialize } from "node:v8";
import { describe, expect, it } from "vitest";
import {
  descendingKey,
  replayObject,
  workerdActorIdFromName,
  workerdNamespaceHash,
} from "../src/bucket/workerd-format.js";
import {
  createCellRuntime,
  DurableObject,
  memoryObjectStore,
  type ObjectStore,
  runInDurableObject,
  workerdBucket,
} from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";

class Counter extends DurableObject {
  increment() {
    const n = ((this.ctx.storage.kv.get("n") as number | undefined) ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS visits (n INTEGER)");
    this.ctx.storage.sql.exec("INSERT INTO visits VALUES (?)", n);
    return n;
  }
  visits() {
    return this.ctx.storage.sql.exec("SELECT count(*) c FROM visits").one().c;
  }
}

type CounterStub = Parameters<typeof runInDurableObject>[0] & {
  increment(): Promise<number>;
  visits(): Promise<number>;
};
const node = (store: ObjectStore, name: string) => {
  const bucket = workerdBucket(store, { scriptName: "b", node: name, leaseTtlMs: 4_000 });
  const rt = createCellRuntime({
    worker: { Counter, default: {} },
    durableObjects: { COUNTER: { className: "Counter" } },
    openSql: nodeSqliteOpener(mkdtempSync(join(tmpdir(), "p72-")), { pageCapture: true }),
    scriptName: "b",
    storage: bucket,
  });
  const ns = rt.env.COUNTER as { getByName(n: string): CounterStub };
  return { rt, bucket, stub: (n: string) => ns.getByName(n) };
};

const dir = mkdtempSync(join(tmpdir(), "p72-db-"));
let files = 0;
function kv(db: Uint8Array, key: string) {
  const path = join(dir, `${files++}.sqlite`);
  writeFileSync(path, db);
  const d = new DatabaseSync(path, { readOnly: true });
  const row = d.prepare("SELECT value FROM _cf_KV WHERE key = ?").get(key) as { value: Uint8Array };
  d.close();
  return deserialize(Buffer.from(row.value));
}

describe("P72 the workerd bucket", () => {
  it("takes its format from the storage, and writes workerd's layout", async () => {
    const store = memoryObjectStore();
    const a = node(store, "aaaa");
    expect(await a.stub("alice").increment()).toBe(1);
    expect(await a.stub("alice").increment()).toBe(2);
    await a.bucket.flush();

    const id = await workerdActorIdFromName("b-Counter", "alice");
    const prefix = `v1/do/${await workerdNamespaceHash("b-Counter")}/${id}/`;
    const own = JSON.parse(
      new TextDecoder().decode((await store.get(`${prefix}leader.json`))?.body),
    );
    expect(own).toEqual({ node: "aaaa", epoch: 1, from: 1 });
    const keys = (await store.list(prefix)).map((k) => k.slice(prefix.length));
    // One snapshot of session 1 (compaction deleted the one it replaced), batches after it.
    expect(keys.filter((k) => k.startsWith(`snapshot/${descendingKey(1)}/`))).toHaveLength(1);
    expect(await store.get("v1/nodes/aaaa.json")).toBeDefined();

    // What workerd would restore: the session's snapshot and batches, replayed.
    const state = await replayObject(1, async (k) => (await store.get(prefix + k))?.body, keys);
    expect(kv(state.databases.get("db") as Uint8Array, "n")).toBe(2);
    await a.rt.close();
    await a.bucket.close();
    // A clean stop releases the object.
    const released = JSON.parse(
      new TextDecoder().decode((await store.get(`${prefix}leader.json`))?.body),
    );
    expect(released).toEqual({ node: "", epoch: 1, from: 1 });
  });

  it("hands an object from one node to the next through the bucket", async () => {
    const store = memoryObjectStore();
    const a = node(store, "aaaa");
    for (let i = 0; i < 3; i++) await a.stub("bob").increment();
    await a.rt.close();
    await a.bucket.close();

    const b = node(store, "bbbb");
    expect(await b.stub("bob").increment()).toBe(4);
    expect(await b.stub("bob").visits()).toBe(4);
    await runInDurableObject(b.stub("bob"), async (_o, ctx) => {
      expect(ctx.storage.kv.get("n")).toBe(4);
    });
    await b.rt.close();
    await b.bucket.close();

    const c = node(store, "cccc");
    expect(await c.stub("bob").increment()).toBe(5);
    await c.rt.close();
    await c.bucket.close();
  });

  it("refuses an object a live node owns", async () => {
    const store = memoryObjectStore();
    const a = node(store, "aaaa");
    await a.stub("carol").increment();
    const b = node(store, "bbbb");
    await expect(b.stub("carol").increment()).rejects.toThrow();
    await a.rt.close();
    await a.bucket.close();
    expect(await b.stub("carol").increment()).toBe(2);
    await b.rt.close();
    await b.bucket.close();
  });
});
