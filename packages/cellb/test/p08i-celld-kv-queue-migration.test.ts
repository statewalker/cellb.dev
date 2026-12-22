import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NodeFilesApi } from "@statewalker/webrun-files-node";
import { describe, expect, it } from "vitest";
import { nodeSqliteOpener } from "../src/adapters/node-sqlite.js";
import {
  celldKvCell,
  celldQueueCell,
  migrateCelldKv,
  migrateCelldQueue,
} from "../src/bindings/celld-migration.js";
import { loadProject } from "../src/project/node-load.js";
import { loadNodeProject } from "../src/project/node-project.js";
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

describe("P08i a move that cannot take every row (statewalker/cellb.dev#274)", () => {
  // What an older CellB kept moves row by row: each row that moved leaves the old cell at once,
  // a row workerd cannot hold (a key it refuses, a value it refuses or whose file is gone)
  // stays there, named in a warning, and the others move all the same. A move that stops for
  // another reason fails the binding's calls until it can finish, and goes on from where it
  // stopped: no row moves twice, so no write made since is overwritten.
  const KV_SCHEMA = `CREATE TABLE __kv (
    name TEXT PRIMARY KEY, value BLOB, blob_id TEXT, size INTEGER NOT NULL, tag TEXT NOT NULL,
    metadata TEXT, expires_at INTEGER) WITHOUT ROWID`;
  const QUEUE_SCHEMA = `CREATE TABLE __queue_messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, body BLOB NOT NULL,
    content_type TEXT NOT NULL, size INTEGER NOT NULL, enqueued_at INTEGER NOT NULL,
    visible_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, lease_id TEXT,
    lease_generation INTEGER NOT NULL DEFAULT 0, leased_until INTEGER,
    purge_on_settle INTEGER NOT NULL DEFAULT 0, dlq_target TEXT, dlq_transfer_id TEXT,
    transfer_kind TEXT, dead_letter_source TEXT)`;
  const text = (s: string) => new TextEncoder().encode(s);

  /** A KV cell as celld's KV kept it: [name, value | {blob, size}, metadata?]. */
  function oldKv(data: string, rows: [string, string | { blob: string; size: number }, string?][]) {
    const kv = new DatabaseSync(fileOf(data, celldKvCell("ns")));
    kv.exec(KV_SCHEMA);
    const put = kv.prepare("INSERT INTO __kv VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const [name, v, metadata] of rows)
      if (typeof v === "string")
        put.run(name, text(v), null, text(v).byteLength, "text", metadata ?? null, null);
      else put.run(name, null, v.blob, v.size, "arrayBuffer", metadata ?? null, null);
    kv.close();
  }
  const oldKvNames = (data: string) => {
    const db = new DatabaseSync(fileOf(data, celldKvCell("ns")), { readOnly: true });
    try {
      return (db.prepare("SELECT name FROM __kv ORDER BY name").all() as { name: string }[]).map(
        (r) => r.name,
      );
    } finally {
      db.close();
    }
  };
  const blobDir = (data: string) => join(data, "files/kv-blobs", celldKvCell("ns").split("/")[1]);

  /** A project with one KV namespace "ns" (and a queue "jobs" whose consumer records bodies). */
  function project(got?: string) {
    const dir = mkdtempSync(join(tmpdir(), "p08i-"));
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "m",
        main: "index.js",
        compatibility_date: "2026-01-01",
        kv_namespaces: [{ binding: "KV", id: "ns" }],
        ...(got && {
          queues: {
            producers: [{ binding: "Q", queue: "jobs" }],
            consumers: [{ queue: "jobs", max_batch_timeout: 0 }],
          },
        }),
      }),
    );
    writeFileSync(
      join(dir, "index.js"),
      got
        ? `globalThis.${got} ??= [];
       export default {
         fetch() { return new Response("") },
         async queue(batch) {
           for (const m of batch.messages) { globalThis.${got}.push(m.body); m.ack(); }
         },
       };`
        : `export default { fetch() { return new Response("") } };`,
    );
    return dir;
  }

  it('keys "-a", "." and "z": every key workerd can hold moves, and a write made since stays', async () => {
    const dir = project();
    const data = mkdtempSync(join(tmpdir(), "p08i-data-"));
    oldKv(data, [
      ["-a", "old-a"],
      [".", "dot"],
      ["z", "old-z"],
    ]);
    const log: string[] = [];
    let p = await loadProject(dir, { data, format: "workerd", log: (m) => log.push(m) });
    try {
      const KV = p.runtime.env.KV as Kv & { put(k: string, v: string): Promise<void> };
      expect((await KV.list()).keys.map((k) => k.name)).toEqual(["-a", "z"]);
      expect(await KV.get("z")).toBe("old-z");
      await KV.put("-a", "new-a");
    } finally {
      await p.runtime.close();
    }
    expect(log.join("\n")).toMatch(/KV namespace "ns": the key\(s\) "\." stay in the cell/);
    expect(oldKvNames(data)).toEqual(["."]);
    log.length = 0;
    p = await loadProject(dir, { data, format: "workerd", log: (m) => log.push(m) });
    try {
      const KV = p.runtime.env.KV as Kv;
      expect(await KV.get("-a")).toBe("new-a");
      expect(await KV.get("z")).toBe("old-z");
    } finally {
      await p.runtime.close();
    }
    // Still named, each time the project opens, while it stays there.
    expect(log.join("\n")).toMatch(/KV namespace "ns": .*"\." .*stay/);
    expect(oldKvNames(data)).toEqual(["."]);
  }, 60_000);

  it("a value whose file is gone or cut short stays in the old cell, named; the others move", async () => {
    const dir = project();
    const data = mkdtempSync(join(tmpdir(), "p08i-data-"));
    oldKv(data, [
      ["a", "one"],
      ["lost", { blob: "d-gone", size: 10 }],
      ["short", { blob: "d-short", size: 10 }],
      ["z", "zz"],
    ]);
    mkdirSync(blobDir(data), { recursive: true });
    writeFileSync(join(blobDir(data), "d-short"), new Uint8Array(5));
    const log: string[] = [];
    const p = await loadProject(dir, { data, format: "workerd", log: (m) => log.push(m) });
    try {
      const KV = p.runtime.env.KV as Kv;
      expect((await KV.list()).keys.map((k) => k.name)).toEqual(["a", "z"]);
      expect(await KV.get("z")).toBe("zz");
      expect(await KV.get("short")).toBe(null);
    } finally {
      await p.runtime.close();
    }
    expect(log.join("\n")).toMatch(/KV namespace "ns": .*"lost", "short".* stay in the cell/);
    expect(oldKvNames(data)).toEqual(["lost", "short"]);
    // Their files stay with them.
    expect(existsSync(join(blobDir(data), "d-short"))).toBe(true);
  }, 60_000);

  it("an entry workerd's KV service refuses stays in the old cell, with the reason; the others move", async () => {
    const dir = project();
    const data = mkdtempSync(join(tmpdir(), "p08i-data-"));
    // 1208 bytes of UTF-8 metadata: over workerd's 1024.
    const tooLong = JSON.stringify({ t: "€".repeat(400) });
    oldKv(data, [
      ["a", "one"],
      ["meta", "m", tooLong],
      ["z", "zz"],
    ]);
    const log: string[] = [];
    const p = await loadProject(dir, { data, format: "workerd", log: (m) => log.push(m) });
    try {
      const KV = p.runtime.env.KV as Kv;
      expect((await KV.list()).keys.map((k) => k.name)).toEqual(["a", "z"]);
    } finally {
      await p.runtime.close();
    }
    expect(log.join("\n")).toMatch(/KV namespace "ns": .*"meta".*413 Metadata length of 1208/);
    expect(oldKvNames(data)).toEqual(["meta"]);
  }, 60_000);

  it("a move that stops for another reason fails the namespace's calls, then goes on from there", async () => {
    const dir = project();
    const data = mkdtempSync(join(tmpdir(), "p08i-data-"));
    oldKv(data, [
      ["a", "one"],
      ["b", { blob: "d-1", size: 70_000 }],
      ["c", "cc"],
    ]);
    mkdirSync(blobDir(data), { recursive: true });
    writeFileSync(join(blobDir(data), "d-1"), new Uint8Array(70_000).fill(7));
    // The project's files fail to read the value's file until `failing` is cleared.
    let failing = true;
    const disk = new NodeFilesApi({ rootDir: join(data, "files") });
    const files = new Proxy(disk, {
      get(t, k) {
        if (k === "read")
          return (path: string, o?: unknown) =>
            failing && String(path).includes("kv-blobs")
              ? (async function* () {
                  yield* [];
                  throw new Error("disk read failed");
                })()
              : t.read(path, o as never);
        const v = Reflect.get(t, k, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const log: string[] = [];
    const { runtime } = await loadNodeProject(dir, {
      openSql: nodeSqliteOpener(data),
      files,
      stateFiles: new NodeFilesApi({ rootDir: data }),
      format: "workerd",
      log: (m) => log.push(m),
    });
    try {
      const KV = runtime.env.KV as Kv;
      await expect(KV.get("a")).rejects.toThrow(/disk read failed/);
      expect(log.join("\n")).toMatch(
        /KV namespace "ns": .*has not moved into workerd's service yet/,
      );
      // What moved left the old cell; the rest waits there.
      expect(oldKvNames(data)).toEqual(["b", "c"]);
      failing = false;
      let c: unknown;
      for (let i = 0; i < 40 && c === undefined; i++)
        c = await KV.get("c").catch(() => new Promise((r) => setTimeout(() => r(undefined), 250)));
      expect(c).toBe("cc");
      expect(await KV.get("a")).toBe("one");
      expect(new Uint8Array((await KV.get("b", "arrayBuffer")) as ArrayBuffer)[69_999]).toBe(7);
      expect(oldKvNames(data)).toEqual([]);
    } finally {
      await runtime.close();
    }
  }, 60_000);

  it("a failed pass leaves what moved gone from the old cell; the next moves only the rest", async () => {
    const data = mkdtempSync(join(tmpdir(), "p08i-data-"));
    oldKv(data, [
      ["a", "one"],
      ["b", "two"],
      ["c", "three"],
    ]);
    const openSql = nodeSqliteOpener(data);
    const files = new NodeFilesApi({ rootDir: join(data, "files") });
    const puts: string[] = [];
    let fail = true;
    const target = {
      async put(key: string) {
        if (key === "b" && fail) {
          fail = false;
          throw new Error("service unavailable");
        }
        puts.push(key);
      },
    };
    await expect(migrateCelldKv(openSql, files, "ns", target)).rejects.toThrow(
      /service unavailable/,
    );
    expect(oldKvNames(data)).toEqual(["b", "c"]);
    expect(await migrateCelldKv(openSql, files, "ns", target)).toBe(2);
    expect(puts).toEqual(["a", "b", "c"]);
    expect(oldKvNames(data)).toEqual([]);
    // Moved once: a later open moves nothing more.
    expect(await migrateCelldKv(openSql, files, "ns", target)).toBe(0);
    expect(puts).toEqual(["a", "b", "c"]);
  });

  /** A queue cell as celld's Queues kept it: [id, content type, body, dead-letter target?]. */
  function oldQueue(data: string, rows: [string, string, Uint8Array, string?][], now: number) {
    const q = new DatabaseSync(fileOf(data, celldQueueCell("jobs")));
    q.exec(QUEUE_SCHEMA);
    const send = q.prepare(
      "INSERT INTO __queue_messages (id, body, content_type, size, enqueued_at, visible_at, dlq_target) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const [id, type, body, dlq] of rows)
      send.run(id, body, type, body.byteLength, now, now, dlq ?? null);
    q.close();
  }
  const oldQueueIds = (data: string) => {
    const db = new DatabaseSync(fileOf(data, celldQueueCell("jobs")), { readOnly: true });
    try {
      return (
        db.prepare("SELECT id FROM __queue_messages ORDER BY seq").all() as { id: string }[]
      ).map((r) => r.id);
    } finally {
      db.close();
    }
  };

  it("messages that cannot be read stay in the old cell, named; the others are delivered once", async () => {
    const got = "__got_p08i_rows";
    const dir = project(got);
    const data = mkdtempSync(join(tmpdir(), "p08i-data-"));
    const now = Date.now();
    oldQueue(
      data,
      [
        ["m1", "text", text("hello")],
        ["m2", "v8", new Uint8Array([0xff, 0x0f, 0x99])],
        ["m3", "json", text("{bad")],
        ["m4", "text", text("world")],
        ["m5", "text", text("to-dlq"), "jobs-dlq"],
      ],
      now,
    );
    const g = globalThis as unknown as Record<string, unknown[] | undefined>;
    const log: string[] = [];
    let p = await loadProject(dir, { data, format: "workerd", log: (m) => log.push(m) });
    try {
      for (let i = 0; i < 300 && (g[got]?.length ?? 0) < 2; i++)
        await new Promise((r) => setTimeout(r, 20));
      expect(g[got]).toEqual(["hello", "world"]);
    } finally {
      await p.runtime.close();
    }
    expect(log.join("\n")).toMatch(/queue "jobs": .*"m2", "m3".* stay in the cell/);
    expect(log.join("\n")).toMatch(/queue "jobs": .*dead-letter/);
    expect(oldQueueIds(data)).toEqual(["m2", "m3", "m5"]);
    // A second open delivers nothing twice.
    p = await loadProject(dir, { data, format: "workerd", log: () => {} });
    try {
      await new Promise((r) => setTimeout(r, 500));
      expect(g[got]).toEqual(["hello", "world"]);
    } finally {
      await p.runtime.close();
    }
  }, 60_000);

  it("a failed pass of a queue leaves the sent messages gone; the next sends only the rest", async () => {
    const data = mkdtempSync(join(tmpdir(), "p08i-data-"));
    const now = Date.now();
    oldQueue(
      data,
      [
        ["m1", "text", text("one")],
        ["m2", "text", text("two")],
        ["m3", "text", text("three")],
      ],
      now,
    );
    const openSql = nodeSqliteOpener(data);
    const sent: unknown[] = [];
    let fail = true;
    const target = {
      async send(body: unknown) {
        if (body === "two" && fail) {
          fail = false;
          throw new Error("service unavailable");
        }
        sent.push(body);
      },
    };
    await expect(migrateCelldQueue(openSql, "jobs", target, { now })).rejects.toThrow(
      /service unavailable/,
    );
    expect(oldQueueIds(data)).toEqual(["m2", "m3"]);
    expect(await migrateCelldQueue(openSql, "jobs", target, { now })).toBe(2);
    expect(sent).toEqual(["one", "two", "three"]);
    expect(oldQueueIds(data)).toEqual([]);
    expect(await migrateCelldQueue(openSql, "jobs", target, { now })).toBe(0);
    expect(sent).toEqual(["one", "two", "three"]);
  });
});
