import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { celldKvCell, celldQueueCell } from "../src/bindings/celld-migration.js";
import { loadProject } from "../src/project/node-load.js";
import { serialize } from "../src/v8/serialize.js";

// A data directory an older CellB wrote, KV and queues in celld's layout (its `__kv` and
// `__queue_messages` cells, a large value in `files/kv-blobs/`), opens with workerd's own
// services in either storage format: the entries and the pending messages are there, now in
// workerd serve's files, and the old rows are gone.

/** The part of the KV binding these checks use. */
interface Kv {
  get(key: string, type?: string): Promise<unknown>;
  getWithMetadata(key: string): Promise<unknown>;
  list(): Promise<{ keys: { name: string; expiration?: number }[] }>;
}

/** Metadata beyond Latin-1, which a host's Headers cannot carry as text. */
const UNICODE_META = '{"n":"€","city":"東京","e":"😀"}';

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
  put.run("unicode", new TextEncoder().encode("u"), null, 1, "text", UNICODE_META, null);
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
  for (const format of ["celld", "workerd"] as const)
    it(`entries and pending messages carry over, into workerd serve's files (${format}'s format)`, async () => {
      const got = `__got_${format}`;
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
        `globalThis.${got} = [];
       export default {
         fetch() { return new Response("") },
         async queue(batch) {
           for (const m of batch.messages) {
             globalThis.${got}.push(m.body instanceof Map ? [...m.body] : m.body);
             m.ack();
           }
         },
       };`,
      );
      const data = mkdtempSync(join(tmpdir(), "p08i-data-"));
      const now = Date.now();
      olderData(data, now);
      const project = await loadProject(dir, { data, format });
      const KV = project.runtime.env.KV as Kv;
      expect(await KV.getWithMetadata("a")).toMatchObject({ value: "one", metadata: { m: 1 } });
      expect(await KV.getWithMetadata("unicode")).toMatchObject({
        value: "u",
        metadata: JSON.parse(UNICODE_META),
      });
      const big = new Uint8Array((await KV.get("big", "arrayBuffer")) as ArrayBuffer);
      expect(big.byteLength).toBe(200_000);
      expect(big[251]).toBe(0);
      expect(await KV.get("expired")).toBe(null);
      const listed = (await KV.list()).keys as { name: string; expiration?: number }[];
      expect(listed.map((k) => k.name)).toEqual(["a", "big", "later", "unicode"]);
      expect(listed[2].expiration).toBe(Math.ceil((now + 3_600_000) / 1000));
      const g = globalThis as unknown as Record<string, unknown[] | undefined>;
      for (let i = 0; i < 300 && (g[got]?.length ?? 0) < 2; i++)
        await new Promise((r) => setTimeout(r, 20));
      expect(g[got]).toEqual(["hello", [["k", 1]]]);
      await project.runtime.close();
      // workerd serve's files hold them now; the old rows are gone.
      expect(existsSync(join(data, "kv/KVNamespace/metadata.sqlite"))).toBe(true);
      // The metadata's text as workerd serve stores it: its UTF-8.
      const nsFile = readdirSync(join(data, "kv/KVNamespace")).find((f) =>
        /^[0-9a-f]{64}\.sqlite$/.test(f),
      );
      const moved = new DatabaseSync(join(data, "kv/KVNamespace", String(nsFile)), {
        readOnly: true,
      });
      expect(
        moved
          .prepare("SELECT typeof(metadata) AS t, hex(metadata) AS h FROM entries WHERE key = ?")
          .get("unicode"),
      ).toEqual({ t: "text", h: Buffer.from(UNICODE_META).toString("hex").toUpperCase() });
      moved.close();
      expect(existsSync(join(data, "queues/QueueShard"))).toBe(true);
      const oldKv = new DatabaseSync(fileOf(data, celldKvCell("ns")), { readOnly: true });
      expect(oldKv.prepare("SELECT COUNT(*) AS n FROM __kv").get()).toEqual({ n: 0 });
      oldKv.close();
      const oldQ = new DatabaseSync(fileOf(data, celldQueueCell("jobs")), { readOnly: true });
      expect(oldQ.prepare("SELECT COUNT(*) AS n FROM __queue_messages").get()).toEqual({ n: 0 });
      oldQ.close();
      // A second open finds nothing left to move, and keeps what was moved.
      const again = await loadProject(dir, { data, format });
      expect(await (again.runtime.env.KV as Kv).get("a")).toBe("one");
      await again.runtime.close();
    }, 60_000);
});

describe("P08i entries workerd's KV binding would refuse", () => {
  // The KV binding takes `expiration` as a 32-bit int (workerd's jsg `int`); workerd's KV service,
  // like the KV CellB kept before, stores any: the move writes through the service. Keys "." and
  // "..", which celld's KV took, workerd's refuses: they stay in the old cell, with a warning.
  it('an expiration in 2100 moves; a key "." stays in the old cell', async () => {
    const dir = mkdtempSync(join(tmpdir(), "p08i-"));
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "m",
        main: "index.js",
        compatibility_date: "2026-01-01",
        kv_namespaces: [{ binding: "KV", id: "ns" }],
      }),
    );
    writeFileSync(join(dir, "index.js"), `export default { fetch() { return new Response("") } };`);
    const data = mkdtempSync(join(tmpdir(), "p08i-data-"));
    const kv = new DatabaseSync(fileOf(data, celldKvCell("ns")));
    kv.exec(`CREATE TABLE __kv (
      name TEXT PRIMARY KEY, value BLOB, blob_id TEXT, size INTEGER NOT NULL, tag TEXT NOT NULL,
      metadata TEXT, expires_at INTEGER) WITHOUT ROWID`);
    const put = kv.prepare("INSERT INTO __kv VALUES (?, ?, ?, ?, ?, ?, ?)");
    put.run("y2100", new TextEncoder().encode("far"), null, 3, "text", null, 4_102_444_800_000);
    put.run(".", new TextEncoder().encode("dot"), null, 3, "text", null, null);
    kv.close();
    const log: string[] = [];
    const project = await loadProject(dir, {
      data,
      format: "workerd",
      log: (m) => log.push(m),
    });
    try {
      const KV = project.runtime.env.KV as Kv;
      expect(await KV.get("y2100")).toBe("far");
      expect((await KV.list()).keys).toEqual([{ name: "y2100", expiration: 4_102_444_800 }]);
    } finally {
      await project.runtime.close();
    }
    expect(log.join("\n")).toMatch(/KV namespace "ns": the key\(s\) "\." stay in the cell/);
    const old = new DatabaseSync(fileOf(data, celldKvCell("ns")), { readOnly: true });
    expect(old.prepare("SELECT name FROM __kv").all()).toEqual([{ name: "." }]);
    old.close();
  }, 60_000);
});
