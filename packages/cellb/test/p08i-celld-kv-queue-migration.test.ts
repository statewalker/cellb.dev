import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { celldKvCell, celldQueueCell } from "../src/bindings/celld-migration.js";
import { loadProject } from "../src/project/node-load.js";
import { serialize } from "../src/v8/serialize.js";

// In workerd's storage format, a data directory an older CellB wrote, KV and queues in celld's
// layout (its `__kv` and `__queue_messages` cells, a large value in `files/kv-blobs/`), opens with
// workerd's own services: the entries and the pending messages are there, now in workerd serve's
// files, and the old rows are gone. In celld's format those cells are the live data: they stay.

/** The parts of the KV binding and the producer these checks use. */
interface KvPut {
  put(key: string, value: unknown, options?: { metadata?: unknown }): Promise<void>;
}
interface Producer {
  send(body: unknown, options?: { delaySeconds?: number }): Promise<void>;
}
interface Kv {
  get(key: string, type?: string): Promise<unknown>;
  getWithMetadata(key: string): Promise<unknown>;
  list(): Promise<{ keys: { name: string; expiration?: number }[] }>;
}

const fileOf = (data: string, cellKey: string) =>
  join(data, `${cellKey.replace(/[^\w.-]/g, "_")}.sqlite`);

function olderData(data: string, now: number) {
  const kv = new DatabaseSync(fileOf(data, celldKvCell("ns")));
  kv.exec(`CREATE TABLE __kv (
    name TEXT PRIMARY KEY, value BLOB, blob_id TEXT, size INTEGER NOT NULL, tag TEXT NOT NULL,
    metadata TEXT, expires_at INTEGER) WITHOUT ROWID`);
  const put = kv.prepare("INSERT INTO __kv VALUES (?, ?, ?, ?, ?, ?, ?)");
  put.run("a", new TextEncoder().encode("one"), null, 3, "text", '{"m":1}', null);
  put.run("big", null, "d-1", 200_000, "arrayBuffer", null, null);
  put.run("later", new TextEncoder().encode("x"), null, 1, "text", null, now + 3_600_000);
  put.run("expired", new TextEncoder().encode("x"), null, 1, "text", null, now - 1000);
  kv.close();
  const blobDir = join(data, "files/kv-blobs", celldKvCell("ns").split("/")[1]);
  mkdirSync(blobDir, { recursive: true });
  writeFileSync(
    join(blobDir, "d-1"),
    new Uint8Array(200_000).map((_, i) => i % 251),
  );
  const q = new DatabaseSync(fileOf(data, celldQueueCell("jobs")));
  q.exec(`CREATE TABLE __queue_messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, body BLOB NOT NULL,
    content_type TEXT NOT NULL, size INTEGER NOT NULL, enqueued_at INTEGER NOT NULL,
    visible_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, lease_id TEXT,
    lease_generation INTEGER NOT NULL DEFAULT 0, leased_until INTEGER,
    purge_on_settle INTEGER NOT NULL DEFAULT 0, dlq_target TEXT, dlq_transfer_id TEXT,
    transfer_kind TEXT, dead_letter_source TEXT)`);
  const send = q.prepare(
    "INSERT INTO __queue_messages (id, body, content_type, size, enqueued_at, visible_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  send.run("m1", new TextEncoder().encode("hello"), "text", 5, now, now);
  send.run("m2", serialize(new Map([["k", 1]])), "v8", 10, now, now);
  q.close();
}

describe("P08i KV and queue data in celld's layout moves to workerd's services", () => {
  it("entries and pending messages carry over, into workerd serve's files (workerd's format)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p08i-"));
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "m",
        main: "index.js",
        compatibility_date: "2026-01-01",
        kv_namespaces: [{ binding: "KV", id: "ns" }],
        queues: {
          producers: [{ binding: "Q", queue: "jobs" }],
          consumers: [{ queue: "jobs", max_batch_timeout: 0 }],
        },
      }),
    );
    writeFileSync(
      join(dir, "index.js"),
      `globalThis.__got = [];
       export default {
         fetch() { return new Response("") },
         async queue(batch) {
           for (const m of batch.messages) {
             globalThis.__got.push(m.body instanceof Map ? [...m.body] : m.body);
             m.ack();
           }
         },
       };`,
    );
    const data = mkdtempSync(join(tmpdir(), "p08i-data-"));
    const now = Date.now();
    olderData(data, now);
    const project = await loadProject(dir, { data, format: "workerd" });
    const KV = project.runtime.env.KV as Kv;
    expect(await KV.getWithMetadata("a")).toMatchObject({ value: "one", metadata: { m: 1 } });
    const big = new Uint8Array((await KV.get("big", "arrayBuffer")) as ArrayBuffer);
    expect(big.byteLength).toBe(200_000);
    expect(big[251]).toBe(0);
    expect(await KV.get("expired")).toBe(null);
    const listed = (await KV.list()).keys as { name: string; expiration?: number }[];
    expect(listed.map((k) => k.name)).toEqual(["a", "big", "later"]);
    expect(listed[2].expiration).toBe(Math.ceil((now + 3_600_000) / 1000));
    const g = globalThis as { __got?: unknown[] };
    for (let i = 0; i < 300 && (g.__got?.length ?? 0) < 2; i++)
      await new Promise((r) => setTimeout(r, 20));
    expect(g.__got).toEqual(["hello", [["k", 1]]]);
    await project.runtime.close();
    // workerd serve's files hold them now; the old rows are gone.
    expect(existsSync(join(data, "kv/KVNamespace/metadata.sqlite"))).toBe(true);
    expect(existsSync(join(data, "queues/QueueShard"))).toBe(true);
    const oldKv = new DatabaseSync(fileOf(data, celldKvCell("ns")), { readOnly: true });
    expect(oldKv.prepare("SELECT COUNT(*) AS n FROM __kv").get()).toEqual({ n: 0 });
    oldKv.close();
    const oldQ = new DatabaseSync(fileOf(data, celldQueueCell("jobs")), { readOnly: true });
    expect(oldQ.prepare("SELECT COUNT(*) AS n FROM __queue_messages").get()).toEqual({ n: 0 });
    oldQ.close();
    // A second open finds nothing left to move, and keeps what was moved.
    const again = await loadProject(dir, { data, format: "workerd" });
    expect(await (again.runtime.env.KV as Kv).get("a")).toBe("one");
    await again.runtime.close();
  }, 60_000);

  it("stay in celld's cells, read and delivered from there (celld's format)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p08i-celld-"));
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "m",
        main: "index.js",
        compatibility_date: "2026-01-01",
        kv_namespaces: [{ binding: "KV", id: "ns" }],
        queues: {
          producers: [{ binding: "Q", queue: "jobs" }],
          consumers: [{ queue: "jobs", max_batch_timeout: 0 }],
        },
      }),
    );
    writeFileSync(
      join(dir, "index.js"),
      `globalThis.__got = [];
       export default {
         fetch() { return new Response("") },
         async queue(batch) {
           for (const m of batch.messages) {
             globalThis.__got.push(m.body);
             m.ack();
           }
         },
       };`,
    );
    const data = mkdtempSync(join(tmpdir(), "p08i-celld-data-"));
    const big = new Uint8Array(2 * 1024 * 1024).map((_, i) => i % 251);
    // Written by CellB in celld's format; the messages, delayed, wait in the queue's cell.
    const first = await loadProject(dir, { data, format: "celld" });
    await (first.runtime.env.KV as KvPut).put("a", "one", { metadata: { m: 1 } });
    await (first.runtime.env.KV as KvPut).put("big", big);
    const Q = first.runtime.env.Q as Producer;
    await Q.send("hello", { delaySeconds: 2 });
    await Q.send({ n: 2 }, { delaySeconds: 2 });
    await first.runtime.close();
    const kvRows = () => {
      const db = new DatabaseSync(fileOf(data, celldKvCell("ns")), { readOnly: true });
      try {
        return db.prepare("SELECT name FROM __kv ORDER BY name").all();
      } finally {
        db.close();
      }
    };
    const queued = () => {
      const db = new DatabaseSync(fileOf(data, celldQueueCell("jobs")), { readOnly: true });
      try {
        return db.prepare("SELECT COUNT(*) AS n FROM __queue_messages").get();
      } finally {
        db.close();
      }
    };
    expect(kvRows()).toEqual([{ name: "a" }, { name: "big" }]);
    expect(queued()).toEqual({ n: 2 });
    const blobDir = join(data, "files/kv-blobs", celldKvCell("ns").split("/")[1]);
    expect(readdirSync(blobDir)).toHaveLength(1);
    // Opened again: nothing moves; KV reads and the queue delivers from the cells.
    const project = await loadProject(dir, { data, format: "celld" });
    const KV = project.runtime.env.KV as Kv;
    expect(await KV.getWithMetadata("a")).toMatchObject({ value: "one", metadata: { m: 1 } });
    const got = new Uint8Array((await KV.get("big", "arrayBuffer")) as ArrayBuffer);
    expect(got.byteLength).toBe(big.byteLength);
    expect(got[251]).toBe(0);
    expect((await KV.list()).keys.map((k) => k.name)).toEqual(["a", "big"]);
    const g = globalThis as { __got?: unknown[] };
    for (let i = 0; i < 300 && (g.__got?.length ?? 0) < 2; i++)
      await new Promise((r) => setTimeout(r, 20));
    expect(g.__got).toEqual(["hello", { n: 2 }]);
    await project.runtime.close();
    expect(kvRows()).toEqual([{ name: "a" }, { name: "big" }]);
    expect(readdirSync(blobDir)).toHaveLength(1);
    expect(existsSync(join(data, "kv"))).toBe(false);
    expect(existsSync(join(data, "queues"))).toBe(false);
  }, 60_000);
});
