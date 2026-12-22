import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { workerdNamespaceHash } from "../src/bucket/workerd-format.js";
import { DurableObject } from "../src/core/durable-object.js";
import { idFromName, namespaceKey } from "../src/core/id.js";
import {
  bucketFormatOf,
  chooseStorageFormat,
  defaultStorageFormat,
  storedFormatOf,
} from "../src/core/storage-format.js";
import {
  createCellRuntime,
  filesApiObjectStore,
  memoryObjectStore,
  type ObjectStore,
  runInDurableObject,
} from "../src/index.js";
import { loadProject, nodeSqliteOpener, startFleetNode, startProjectShards } from "../src/node.js";

// New data directories, pools and buckets are kept in workerd's storage format; data already
// kept in celld's (CellB 0.29's default) stays in celld's, with a deprecation warning, until it can
// be converted (statewalker/cellb.dev#326). The format comes from: the `format` option, else the
// data that is there, else CELLB_STORAGE_FORMAT, else workerd's. The fixtures are what CellB
// 0.29.0 wrote for test/fixtures/cellb-0.29/project (its README says how).

const FIXTURES = join(import.meta.dirname, "fixtures", "cellb-0.29");
const PROJECT = join(FIXTURES, "project");

const temps: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "p08l-"));
  temps.push(d);
  return d;
};
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
});

interface Written {
  counter: number;
  sql: number;
  unique: string;
}
/** A data directory as CellB 0.29.0 left it, in its default format (celld's) or workerd's. */
function dataOf029(format: "celld" | "workerd", dir = temp()): { dir: string; written: Written } {
  const f = JSON.parse(readFileSync(join(FIXTURES, `data-${format}.json`), "utf8")) as {
    written: Written;
    files: Record<string, string>;
  };
  for (const [path, gz] of Object.entries(f.files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), gunzipSync(Buffer.from(gz, "base64")));
  }
  return { dir, written: f.written };
}
/**
 * A bucket as CellB 0.29.0 left it: its celld fleet layout, or its workerd cluster's; of
 * `project/`, else of the fixture `of` names (`kv-queue`).
 */
async function bucketOf029(
  format: "celld" | "workerd",
  store: ObjectStore = memoryObjectStore(),
  of?: string,
) {
  const file = of ? `bucket-${of}-${format}.json` : `bucket-${format}.json`;
  const f = JSON.parse(readFileSync(join(FIXTURES, file), "utf8")) as {
    written: Written;
    objects: Record<string, { body: string; attrs?: Record<string, unknown> }>;
  };
  for (const [key, o] of Object.entries(f.objects))
    await store.put(key, gunzipSync(Buffer.from(o.body, "base64")), undefined, o.attrs);
  return { store, written: f.written };
}

/** Every entry under `dir`, directories ending in `/`. */
const entries = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((f) => (statSync(join(dir, f)).isDirectory() ? `${f}/` : f))
    .sort();

/** Runs `paths` on the fixture's project over `data`; answers the bodies and the host's log. */
async function run(data: string, paths: string[], format?: "celld" | "workerd") {
  const log: string[] = [];
  const project = await loadProject(PROJECT, {
    data,
    log: (m) => log.push(m),
    ...(format ? { format } : {}),
  });
  try {
    const out = [];
    for (const path of paths)
      out.push(await (await project.fetch(new Request(`http://x${path}`))).json());
    return { out, log, warnings: log.filter((m) => /deprecated/.test(m)) };
  } finally {
    await project.close();
  }
}

/** What the fixture's `/read` gives after one `/write` and `reads` reads before. */
const read = (reads = 0, unique = true) => ({
  counter: 2 + reads,
  sql: 2 + reads,
  unique: unique ? 2 + reads : null,
  d1: 1,
  kv: "v",
  r2: "hello",
});

describe("P08l the default storage format", () => {
  it("workerd's, unless CELLB_STORAGE_FORMAT=celld", () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    expect(defaultStorageFormat()).toBe("workerd");
    vi.stubEnv("CELLB_STORAGE_FORMAT", "workerd");
    expect(defaultStorageFormat()).toBe("workerd");
    vi.stubEnv("CELLB_STORAGE_FORMAT", "celld");
    expect(defaultStorageFormat()).toBe("celld");
  });
});

describe("P08l what a store's files tell of its format", () => {
  const celldId = idFromName(namespaceKey("fmt", "Counter", "celld"), "c").toString();
  const workerdId = idFromName(namespaceKey("fmt", "Counter", "workerd"), "c").toString();
  it("workerd's layout; objects by the namespace their ids belong to; CellB's other flat files", () => {
    expect(storedFormatOf([], "fmt")).toBeUndefined();
    // Both formats' directories (R2's, and workerd's KV and Queues services', which both formats
    // run), and files that are no database.
    const kv = ["kv/", "kv/KVNamespace/", "kv/KVNamespace/metadata.sqlite", "kv/blobs/"];
    const queues = ["queues/", "queues/QueueShard/", "queues/QueueShard/metadata.sqlite"];
    expect(storedFormatOf(["files/", "files/a", "r2/", "r2/lock", "notes.txt"], "fmt")).toBe(
      undefined,
    );
    expect(storedFormatOf([...kv, ...queues], "fmt")).toBe(undefined);
    for (const workerd of [
      ["cache/"],
      ["d1/", "d1/D1Database/"],
      ["fmt-Counter/", `fmt-Counter/${workerdId}.sqlite`, ...kv],
      [`/fmt-Counter/${workerdId}.sqlite`], // an OPFS pool's name
      ["fmt-Counter/metadata.sqlite"],
      ["__cellb-copies.sqlite"],
      [`Counter_${workerdId}.sqlite`], // CellB 0.29's flat name, an id of workerd's namespace
    ])
      expect(storedFormatOf(workerd, "fmt"), workerd.join()).toBe("workerd");
    for (const celld of [
      [`Counter_${celldId}.sqlite`, `Counter_${celldId}.sqlite-wal`],
      [`/Counter_${celldId}.sqlite`, "/__cellb_alarms.sqlite"],
      [`Counter_${celldId}_facets_x.sqlite`, "files/"],
      [`Counter_${celldId}.sqlite`, ...kv, ...queues, ...kv.map((p) => `/${p}`)],
    ])
      expect(storedFormatOf(celld, "fmt"), celld.join()).toBe("celld");
    // Flat files that tell neither: KV's cell (celld's in both formats up to 0.29), the alarm
    // index, an object of another script's namespace.
    for (const legacy of [
      ["__KvNamespace_cca686610d0cca0badf900d48f0efe417bd05d5220e8abdc3e989e951c38d6eb.sqlite"],
      ["__cellb_alarms.sqlite", "files/"],
      [`Counter_${idFromName(namespaceKey("other", "Counter", "celld"), "c")}.sqlite`],
    ])
      expect(storedFormatOf(legacy, "fmt"), legacy.join()).toBe("legacy");
    expect(storedFormatOf([`Counter_${celldId}.sqlite`, "cache/"], "fmt")).toBe("mixed");
  });

  it("chosen: as named, else as found, else CELLB_STORAGE_FORMAT, else workerd's", () => {
    const log = vi.fn();
    const found = (format?: "celld" | "workerd" | "legacy" | "mixed") => () => ({
      format,
      name: "data directory /d",
    });
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    expect(chooseStorageFormat("celld", found("workerd"), log)).toBe("celld");
    expect(chooseStorageFormat(undefined, found(), log)).toBe("workerd");
    expect(chooseStorageFormat(undefined, () => undefined, log)).toBe("workerd");
    expect(chooseStorageFormat(undefined, found("workerd"), log)).toBe("workerd");
    expect(log).not.toHaveBeenCalled();
    expect(chooseStorageFormat(undefined, found("celld"), log)).toBe("celld");
    expect(chooseStorageFormat(undefined, found("legacy"), log)).toBe("celld");
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0][0]).toMatch(
      /the data in data directory \/d is in celld's storage format, which is deprecated.*format: "celld".*statewalker\/cellb\.dev#326/,
    );
    expect(() => chooseStorageFormat(undefined, found("mixed"), log)).toThrow(/both/);
    log.mockClear();
    vi.stubEnv("CELLB_STORAGE_FORMAT", "workerd");
    expect(chooseStorageFormat(undefined, found(), log)).toBe("workerd");
    expect(chooseStorageFormat(undefined, found("legacy"), log)).toBe("workerd");
    expect(chooseStorageFormat(undefined, found("celld"), log)).toBe("celld"); // found wins
    expect(log).toHaveBeenCalledTimes(1);
    log.mockClear();
    vi.stubEnv("CELLB_STORAGE_FORMAT", "celld");
    expect(chooseStorageFormat(undefined, found(), log)).toBe("celld");
    expect(chooseStorageFormat(undefined, found("workerd"), log)).toBe("workerd"); // found wins
    expect(chooseStorageFormat(undefined, found("celld"), log)).toBe("celld");
    expect(log).not.toHaveBeenCalled(); // celld's format named by the environment
  });
});

describe("P08l a Node data directory", () => {
  it("an empty one: workerd's format, workerd serve's layout, no warning", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const data = temp();
    const { out, warnings } = await run(data, ["/write", "/read"]);
    expect(warnings).toEqual([]);
    expect(out[1]).toMatchObject({ counter: 2, sql: 2, d1: 1, kv: "v", r2: "hello" });
    const files = entries(data);
    expect(files).toContain("cache/");
    expect(files).toContain(
      `fmt-Counter/${idFromName(namespaceKey("fmt", "Counter", "workerd"), "c")}.sqlite`,
    );
    expect(files.filter((f) => !f.includes("/"))).toEqual([]); // no flat file
  }, 30_000);

  it("CellB 0.29's (celld's format): kept, data readable, warned once", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const { dir, written } = dataOf029("celld");
    // The data's databases: the objects', D1's and KV's cells (not CellB's own records).
    const before = entries(dir).filter((f) => /^(?!__cellb_).*\.sqlite$/.test(f));
    const first = await run(dir, [`/read?unique=${written.unique}`]);
    expect(first.out).toEqual([read()]);
    expect(first.warnings).toHaveLength(1);
    expect(first.warnings[0]).toContain(dir);
    expect(first.warnings[0]).toMatch(/format: "celld"/);
    // celld's flat files, where they were; nothing of workerd's layout.
    const after = entries(dir);
    for (const f of before) expect(after).toContain(f);
    expect(after).not.toContain("cache/");
    expect(after.some((f) => /^fmt-/.test(f))).toBe(false);
    // Again: the same, and named, no warning.
    const second = await run(dir, [`/read?unique=${written.unique}`]);
    expect(second.out).toEqual([read(1)]);
    expect(second.warnings).toHaveLength(1);
    const named = await run(dir, [`/read?unique=${written.unique}`], "celld");
    expect(named.out).toEqual([read(2)]);
    expect(named.warnings).toEqual([]);
  }, 30_000);

  it("CellB 0.29's in workerd's format: kept, moved into workerd's layout, no warning", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const { dir, written } = dataOf029("workerd");
    const { out, warnings } = await run(dir, [`/read?unique=${written.unique}`]);
    expect(out).toEqual([read()]);
    expect(warnings).toEqual([]);
    expect(entries(dir)).toContain("cache/");
    expect(entries(dir).some((f) => /^Counter_/.test(f))).toBe(false); // moved in
  }, 30_000);

  it("written in workerd's format by this version: kept, no warning", async () => {
    const data = temp();
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    await run(data, ["/write"], "workerd");
    // Not even CELLB_STORAGE_FORMAT=celld takes the data for celld's.
    vi.stubEnv("CELLB_STORAGE_FORMAT", "celld");
    const { out, warnings } = await run(data, ["/read"]);
    expect(out[0]).toMatchObject({ counter: 2, sql: 2, d1: 1, kv: "v", r2: "hello" });
    expect(warnings).toEqual([]);
  }, 30_000);

  it("written in celld's format by this version: kept, warned", async () => {
    const data = temp();
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    await run(data, ["/write"], "celld");
    const { out, warnings } = await run(data, ["/read"]);
    expect(out[0]).toMatchObject({ counter: 2, sql: 2, d1: 1, kv: "v", r2: "hello" });
    expect(warnings).toHaveLength(1);
    expect(existsSync(join(data, "cache"))).toBe(false);
  }, 30_000);

  it("CellB's flat files that tell no format: celld's, unless CELLB_STORAGE_FORMAT names one", async () => {
    // Only KV's cell and CellB's records: celld's cells in both formats up to 0.29.
    const legacy = () => {
      const { dir } = dataOf029("celld");
      for (const f of readdirSync(dir)) if (/^(Counter|SqlOnly)_/.test(f)) rmSync(join(dir, f));
      return dir;
    };
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const kept = await run(legacy(), ["/read"]);
    expect(kept.out[0]).toMatchObject({ counter: 1, d1: 1, kv: "v", r2: "hello" });
    expect(kept.warnings).toHaveLength(1);
    vi.stubEnv("CELLB_STORAGE_FORMAT", "workerd");
    const dir = legacy();
    const moved = await run(dir, ["/read"]);
    expect(moved.out[0]).toMatchObject({ counter: 1, d1: 1, kv: "v", r2: "hello" });
    expect(moved.warnings).toEqual([]);
    expect(entries(dir)).toContain("cache/");
  }, 30_000);

  it("objects of both formats: refused, the format to be named", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const { dir } = dataOf029("celld");
    mkdirSync(join(dir, "cache"));
    await expect(run(dir, ["/read"])).rejects.toThrow(/both celld's and workerd's/);
    expect((await run(dir, ["/read"], "celld")).out[0]).toMatchObject({ counter: 2 });
  }, 30_000);
});

class Counter extends DurableObject {
  async bump() {
    const n = ((await this.ctx.storage.get<number>("n")) ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    return n;
  }
}
/** A runtime over `dir` with nothing but its opener: the format as it chooses it. */
async function bump(dir: string, log: (m: string) => void) {
  const rt = createCellRuntime({
    worker: { Counter, default: {} },
    durableObjects: { C: { className: "Counter" } },
    scriptName: "fmt",
    openSql: nodeSqliteOpener(dir),
    log,
  });
  try {
    // biome-ignore lint/suspicious/noExplicitAny: a namespace of the runtime
    const stub = (rt.env.C as any).getByName("c");
    return await runInDurableObject(stub, async (o: Counter, ctx) => ({
      n: await o.bump(),
      id: ctx.id.toString(),
    }));
  } finally {
    await rt.close();
  }
}

describe("P08l the bare runtime over a data directory", () => {
  it("empty: workerd's ids and layout; celld's data: kept, warned once", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const log = vi.fn();
    const fresh = temp();
    expect(await bump(fresh, log)).toEqual({
      n: 1,
      id: idFromName(namespaceKey("fmt", "Counter", "workerd"), "c").toString(),
    });
    expect(entries(fresh)).toContain("fmt-Counter/");
    expect(log).not.toHaveBeenCalled();
    const { dir } = dataOf029("celld");
    expect(await bump(dir, log)).toEqual({
      n: 2,
      id: idFromName(namespaceKey("fmt", "Counter", "celld"), "c").toString(),
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain(dir);
    // workerd's data, written just now: no warning.
    expect((await bump(fresh, log)).n).toBe(2);
    expect(log).toHaveBeenCalledTimes(1);
  }, 30_000);
});

describe("P08l a bucket", () => {
  it("celld's fleet, workerd's cluster, or none, in every kind of store", async () => {
    const kinds: [string, () => ObjectStore][] = [
      ["memory", memoryObjectStore],
      ["files", () => filesApiObjectStore(new MemFilesApi(), "")],
    ];
    for (const [kind, make] of kinds) {
      expect(await bucketFormatOf(make()), kind).toBeUndefined();
      expect(await bucketFormatOf((await bucketOf029("celld", make())).store), kind).toBe("celld");
      expect(await bucketFormatOf((await bucketOf029("workerd", make())).store), kind).toBe(
        "workerd",
      );
      const r2Only = make();
      await r2Only.put("r2/bucket/k", new TextEncoder().encode("x"));
      expect(await bucketFormatOf(r2Only), kind).toBeUndefined();
      const both = (await bucketOf029("celld", make())).store;
      await both.put("v1/nodes/n.json", new TextEncoder().encode("{}"));
      expect(await bucketFormatOf(both), kind).toBe("mixed");
    }
  });
});

describe("P08l a fleet node's bucket", () => {
  const KEY = "k".repeat(64);
  it("CellB 0.29's celld fleet: a celld node, data readable, warned", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const { store, written } = await bucketOf029("celld");
    const log = vi.fn();
    const node = await startFleetNode({ dir: PROJECT, store, listen: "127.0.0.1:0", log });
    try {
      // Everything it wrote: its objects, D1's and R2's in place, and KV's, which moves from the
      // cell CellB 0.29 kept it in into workerd's KV service, inside that cell
      // (bindings/celld-migration.ts).
      const r = await fetch(`${node.url}/read?unique=${written.unique}`);
      expect(await r.json()).toEqual(read());
    } finally {
      await node.close();
    }
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/deprecated/);
    expect((await store.list("v1/")).length).toBe(0);
  }, 60_000);

  it("CellB 0.29's workerd cluster: a workerd node, no warning", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const { store, written } = await bucketOf029("workerd");
    const log = vi.fn();
    const node = await startFleetNode({
      dir: PROJECT,
      store,
      listen: "127.0.0.1:0",
      clusterKey: KEY,
      log,
    });
    try {
      // Everything it wrote: its objects in place; D1's and KV's, which CellB 0.29 kept under
      // other namespaces of a workerd cluster's bucket (`fmt-__D1Database`, `fmt-__KvNamespace`),
      // moved into workerd's D1 and KV objects; and R2's, which it kept in celld's layout
      // (`r2/<bucket>/`), moved into workerd's cluster's (bindings/r2-cluster.ts).
      const r = await fetch(`${node.url}/read?unique=${written.unique}`);
      expect(await r.json()).toEqual(read());
    } finally {
      await node.close();
    }
    expect(log).not.toHaveBeenCalled();
    expect(await store.list("r2/")).toEqual([]);
    expect(await store.list("v1/services/r2/")).toEqual(["v1/services/r2/bucket/k"]);
    const moved = (await store.get("v1/services/r2/bucket/k"))!;
    expect(new TextDecoder().decode(moved.body)).toBe("hello");
    expect(Object.keys(moved.attrs?.metadata ?? {})).toEqual(["workerd-r2"]);
  }, 60_000);

  it("an empty bucket: workerd's cluster, which needs its key", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    await expect(
      startFleetNode({ dir: PROJECT, store: memoryObjectStore(), listen: "127.0.0.1:0" }),
    ).rejects.toThrow(/cluster key[\s\S]*format: "celld"/);
    const store = memoryObjectStore();
    const node = await startFleetNode({
      dir: PROJECT,
      store,
      listen: "127.0.0.1:0",
      clusterKey: KEY,
    });
    try {
      expect(await (await fetch(`${node.url}/write`)).json()).toMatchObject({ counter: 1 });
    } finally {
      await node.close();
    }
    expect((await store.list("v1/")).length).toBeGreaterThan(0);
    expect((await store.list("cells/")).length).toBe(0);
  }, 60_000);
});

describe("P08l KV entries and queued messages CellB 0.29 left in a fleet's bucket", () => {
  const KEY = "k".repeat(64);
  /** `kv-queue/` after the upgrade: its queue consumed, a route listing its KV, one writing it. */
  const reader = () => {
    const dir = temp();
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "fmt",
        main: "index.js",
        compatibility_date: "2026-01-01",
        kv_namespaces: [{ binding: "KV", id: "kv-2" }],
        queues: {
          producers: [{ binding: "Q", queue: "jobs" }],
          consumers: [{ queue: "jobs", max_batch_timeout: 0 }],
        },
      }),
    );
    writeFileSync(
      join(dir, "index.js"),
      `const got = [];
      const shown = (b) =>
        b instanceof Map ? { map: [...b] }
        : b instanceof ArrayBuffer ? { bytes: [...new Uint8Array(b)] }
        : ArrayBuffer.isView(b) ? { bytes: [...new Uint8Array(b.buffer, b.byteOffset, b.byteLength)] }
        : b;
      export default {
        async fetch(request, env) {
          if (new URL(request.url).pathname === "/put") {
            await env.KV.put("plain", "changed");
            return new Response("");
          }
          const entries = {};
          for (const k of (await env.KV.list()).keys) {
            const { value, metadata } = await env.KV.getWithMetadata(k.name);
            entries[k.name] = { value, metadata, expiration: k.expiration ?? null };
          }
          // 0.29's value over 64 KiB, by its size and content (0.29's were i % 251).
          const b = await env.KV.get("large", "arrayBuffer");
          const large = b && {
            bytes: b.byteLength,
            patterned: new Uint8Array(b).every((x, i) => x === i % 251),
          };
          return Response.json({ entries, large, got });
        },
        async queue(batch) {
          for (const m of batch.messages) {
            got.push(shown(m.body));
            m.ack();
          }
        },
      };`,
    );
    return dir;
  };
  const ENTRIES = {
    both: { value: "b", metadata: { n: 2 }, expiration: 4102444800 },
    expiring: { value: "until 2100", metadata: null, expiration: 4102444800 },
    meta: { value: "with metadata", metadata: { m: 1, city: "東京" }, expiration: null },
    plain: { value: "v", metadata: null, expiration: null },
  };
  const MESSAGES = [
    "hello",
    { a: 1 },
    "as text",
    { map: [["k", 1]] },
    { bytes: [1, 2, 3] },
    [1, 2],
  ];
  type Read = { entries: Record<string, unknown>; large: unknown; got: unknown[] };
  const readOf = async (url: string): Promise<Read> => (await fetch(url)).json() as Promise<Read>;
  /** The messages the nodes' consumers got, once they got `n` (or after 10 s). */
  const consumed = async (urls: string[], n: number) => {
    let got: unknown[] = [];
    for (let i = 0; i < 200; i++) {
      got = (await Promise.all(urls.map(readOf))).flatMap((r) => r.got);
      if (got.length >= n) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    return got;
  };
  const start = (store: ObjectStore, format: "celld" | "workerd", log: (m: string) => void) =>
    startFleetNode({
      dir: reader(),
      store,
      listen: "127.0.0.1:0",
      log,
      ...(format === "workerd" ? { clusterKey: KEY } : {}),
    });
  /** 0.29's value over 64 KiB (over workerd KV's inline limit, under celld's). */
  const LARGE = { bytes: 100_000, patterned: true };
  /**
   * What stays in CellB 0.29's cell: the value over 1 MiB, whose bytes a 0.29 fleet node kept in
   * its memory, so they are gone.
   */
  const keptBlob = /"kv-2": the key\(s\) "blob" stay[\s\S]*its value's file \S+ is gone/;

  for (const format of ["celld", "workerd"] as const)
    it(`in a ${format === "celld" ? "celld fleet" : "workerd cluster"}: moved once, nothing lost`, async () => {
      vi.stubEnv("CELLB_STORAGE_FORMAT", "");
      const { store } = await bucketOf029(format, memoryObjectStore(), "kv-queue");
      const log = vi.fn();
      const node = await start(store, format, log);
      try {
        // The first read sees every entry, with its metadata and expiration: the binding's
        // calls wait for the move.
        expect(await readOf(node.url)).toMatchObject({ entries: ENTRIES, large: LARGE });
        expect(await consumed([node.url], MESSAGES.length)).toEqual(MESSAGES);
        await fetch(`${node.url}/put`);
      } finally {
        await node.close();
      }
      // The value over 64 KiB moved into the bucket (workerd KV's blobs, as its cluster keeps
      // them); the one whose bytes are gone stays in the old cell, with a warning.
      const said = log.mock.calls.flat().join("\n");
      expect(said).toMatch(keptBlob);
      expect(said).not.toMatch(/"large"/);
      // Opened again: what moved is not moved again over what was written since.
      const again = await start(store, format, vi.fn());
      try {
        expect(await readOf(again.url)).toMatchObject({
          entries: { ...ENTRIES, plain: { value: "changed", metadata: null, expiration: null } },
        });
        await new Promise((r) => setTimeout(r, 500));
        expect((await readOf(again.url)).got).toEqual([]);
      } finally {
        await again.close();
      }
    }, 60_000);

  it("an owner that cannot be reached: the namespace's calls fail, never read it empty, until it moved", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const { store } = await bucketOf029("celld", memoryObjectStore(), "kv-queue");
    const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
    // The KV namespace's old cell is owned by a node whose lease is live but which answers
    // nothing: the move cannot run until its lease runs out.
    const [own] = (await store.list("cells/__KvNamespace:")).filter((k) => k.endsWith("/own.json"));
    await store.put(own, json({ node: "ghost", epoch: 1 }));
    const lease = (ms: number) => ({ node: "ghost", addr: "127.0.0.1:1", expires_ms: ms });
    await store.put("nodes/ghost.json", json(lease(Date.now() + 60_000)));
    const log = vi.fn();
    const node = await start(store, "celld", log);
    try {
      expect((await fetch(node.url)).status).toBe(500);
      expect(log.mock.calls.flat().join("\n")).toMatch(
        /KV namespace "kv-2"[\s\S]*has not moved into workerd's service yet/,
      );
      // The owner's lease runs out: a later call moves the namespace (here), then reads it all.
      await store.put("nodes/ghost.json", json(lease(Date.now() - 1)));
      let r: Response | undefined;
      for (let i = 0; i < 100 && r?.status !== 200; i++) {
        if (i) await new Promise((res) => setTimeout(res, 200));
        r = await fetch(node.url);
      }
      expect(r?.status).toBe(200);
      expect(await r?.json()).toMatchObject({ entries: ENTRIES, large: LARGE });
    } finally {
      await node.close();
    }
  }, 60_000);

  for (const format of ["celld", "workerd"] as const)
    it(`a ${format === "celld" ? "celld fleet" : "workerd cluster"} without them: looking makes none`, async () => {
      vi.stubEnv("CELLB_STORAGE_FORMAT", "");
      const store = memoryObjectStore();
      // KV and D1 (PROJECT), KV and a queue (reader): each written or read once.
      for (const dir of [PROJECT, reader()]) {
        const node = await startFleetNode({
          dir,
          store,
          listen: "127.0.0.1:0",
          format,
          ...(format === "workerd" ? { clusterKey: KEY } : {}),
        });
        try {
          expect((await fetch(`${node.url}/write`)).status).toBe(200);
        } finally {
          await node.close();
        }
      }
      // The cells CellB 0.29 kept them in were looked for in the bucket's listing, never opened:
      // none was made (a celld fleet keeps D1's in place).
      const old =
        format === "celld"
          ? ["cells/__KvNamespace:", "cells/__Queue:"]
          : await Promise.all(
              ["fmt-__KvNamespace", "fmt-__Queue", "fmt-__D1Database"].map(
                async (k) => `v1/do/${await workerdNamespaceHash(k)}/`,
              ),
            );
      for (const prefix of old) expect(await store.list(prefix), prefix).toEqual([]);
      expect((await store.list(format === "celld" ? "cells/" : "v1/do/")).length).toBeGreaterThan(
        0,
      );
    }, 60_000);

  for (const format of ["celld", "workerd"] as const)
    it(`two nodes of a ${format === "celld" ? "celld fleet" : "workerd cluster"} starting at once: one moves, neither reads before it is done`, async () => {
      vi.stubEnv("CELLB_STORAGE_FORMAT", "");
      const { store } = await bucketOf029(format, memoryObjectStore(), "kv-queue");
      const nodes = await Promise.all([
        start(store, format, vi.fn()),
        start(store, format, vi.fn()),
      ]);
      try {
        const reads = await Promise.all(nodes.map((n) => readOf(n.url)));
        for (const r of reads) expect(r).toMatchObject({ entries: ENTRIES, large: LARGE });
        // Each message once: had both nodes moved them, the queue would hold each twice.
        const urls = nodes.map((n) => n.url);
        expect(await consumed(urls, MESSAGES.length)).toHaveLength(MESSAGES.length);
        await new Promise((r) => setTimeout(r, 500));
        const got = await consumed(urls, MESSAGES.length);
        expect(new Set(got.map((m) => JSON.stringify(m)))).toEqual(
          new Set(MESSAGES.map((m) => JSON.stringify(m))),
        );
        expect(got).toHaveLength(MESSAGES.length);
      } finally {
        await Promise.all(nodes.map((n) => n.close()));
      }
    }, 60_000);
});

describe("P08l KV entries and queued messages CellB 0.29 left in the threads' LTX log", () => {
  // `startProjectShards({ files })` keeps the cells' LTX log in a FilesApi: the cells CellB 0.29
  // kept the namespace and the queue in are found from its listing and moved by the thread that
  // runs them, as on a bucket (values over 64 KiB into the files, which every thread reads).
  const project = () => {
    const dir = temp();
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "fmt",
        main: "index.js",
        compatibility_date: "2026-01-01",
        kv_namespaces: [
          { binding: "KV", id: "kv-2" },
          { binding: "GOT", id: "got" },
        ],
        queues: {
          producers: [{ binding: "Q", queue: "jobs" }],
          consumers: [{ queue: "jobs", max_batch_timeout: 0 }],
        },
      }),
    );
    // The consumer counts each body it gets in GOT: the threads share KV, not their memory.
    writeFileSync(
      join(dir, "index.js"),
      `const shown = (b) =>
        b instanceof Map ? { map: [...b] }
        : b instanceof ArrayBuffer ? { bytes: [...new Uint8Array(b)] }
        : ArrayBuffer.isView(b) ? { bytes: [...new Uint8Array(b.buffer, b.byteOffset, b.byteLength)] }
        : b;
      export default {
        async fetch(request, env) {
          if (new URL(request.url).pathname === "/got") {
            const got = {};
            for (const k of (await env.GOT.list()).keys) got[k.name] = Number(await env.GOT.get(k.name));
            return Response.json(got);
          }
          // Values of more than 1000 bytes by their size and content (0.29's were i % 251).
          const entries = {};
          for (const k of (await env.KV.list()).keys) {
            const { value, metadata } = await env.KV.getWithMetadata(k.name, "arrayBuffer");
            const b = new Uint8Array(value);
            entries[k.name] = {
              value: b.length > 1000
                ? { bytes: b.length, patterned: b.every((x, i) => x === i % 251) }
                : new TextDecoder().decode(b),
              metadata,
              expiration: k.expiration ?? null,
            };
          }
          return Response.json(entries);
        },
        async queue(batch, env) {
          for (const m of batch.messages) {
            const k = JSON.stringify(shown(m.body));
            await env.GOT.put(k, String(Number((await env.GOT.get(k)) ?? 0) + 1));
            m.ack();
          }
        },
      };`,
    );
    return dir;
  };

  it("the namespace and the queue move once; what the threads read is all of it", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const f = JSON.parse(readFileSync(join(FIXTURES, "files-kv-queue-shards.json"), "utf8")) as {
      files: Record<string, string>;
    };
    const files = new MemFilesApi();
    for (const [path, gz] of Object.entries(f.files))
      await files.write(path, [gunzipSync(Buffer.from(gz, "base64"))]);
    const dir = project();
    const read = async (app: { fetch(r: Request): Promise<Response> }, path = "/") =>
      (await app.fetch(new Request(`http://x${path}`))).json() as Promise<Record<string, unknown>>;
    const got = async (app: { fetch(r: Request): Promise<Response> }, n: number) => {
      let g: Record<string, unknown> = {};
      for (let i = 0; i < 200 && Object.keys(g).length < n; i++) {
        if (i) await new Promise((r) => setTimeout(r, 50));
        g = await read(app, "/got");
      }
      return g;
    };
    const expected = {
      both: { value: "b", metadata: { n: 2 }, expiration: 4102444800 },
      expiring: { value: "until 2100", metadata: null, expiration: 4102444800 },
      meta: { value: "with metadata", metadata: { m: 1, city: "東京" }, expiration: null },
      plain: { value: "v", metadata: null, expiration: null },
      large: { value: { bytes: 100_000, patterned: true }, metadata: null, expiration: null },
    };
    const bodies = Object.fromEntries(
      ["hello", { a: 1 }, "as text", { map: [["k", 1]] }, { bytes: [1, 2, 3] }, [1, 2]].map((b) => [
        JSON.stringify(b),
        1,
      ]),
    );
    for (const run of [1, 2]) {
      const app = await startProjectShards({ shards: 2, dir, files });
      try {
        // Every thread: the first calls wait for the move.
        for (let i = 0; i < 4; i++) expect(await read(app), `run ${run}`).toEqual(expected);
        expect(await got(app, 6)).toEqual(bodies);
        await new Promise((r) => setTimeout(r, 300));
        expect(await read(app, "/got")).toEqual(bodies); // each once, on the second run too
      } finally {
        await app.close();
      }
    }
  }, 60_000);
});

describe("P08l the threads of startProjectShards", () => {
  // An object's id routes it to its thread, and is computed in the format: the threads agree.
  // Each write makes an object of `newUniqueId()`, on a thread its random id picks: `until` keeps
  // writing (64 writes at most) until what it waits for is there.
  const writes = async (data: string, log: (m: string) => void, until = () => true) => {
    const app = await startProjectShards({ shards: 2, dir: PROJECT, data, log });
    try {
      for (let i = 0; i < 4 || (!until() && i < 64); i++)
        expect((await app.fetch(new Request("http://x/write"))).status).toBe(200);
    } finally {
      await app.close();
    }
  };
  const workerdEntries = (dir: string) => entries(dir).filter((e) => /^(cache|fmt-)/.test(e));

  it("celld's data in one thread's directory: celld's in every thread, warned once", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const data = temp();
    dataOf029("celld", join(data, "s0"));
    const log = vi.fn();
    const inS1 = () =>
      existsSync(join(data, "s1")) &&
      entries(join(data, "s1")).some((e) => /^SqlOnly_[0-9a-f]{64}\.sqlite$/.test(e));
    await writes(data, log, inS1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain(data);
    expect(workerdEntries(join(data, "s0"))).toEqual([]);
    expect(workerdEntries(join(data, "s1"))).toEqual([]);
    expect(inS1()).toBe(true);
  }, 60_000);

  it("empty directories: workerd's in every thread, no warning", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const data = temp();
    const log = vi.fn();
    await writes(data, log);
    expect(log).not.toHaveBeenCalled();
    for (const s of ["s0", "s1"])
      expect(
        entries(join(data, s)).filter((e) => /^[A-Za-z]+_[0-9a-f]{64}\.sqlite$/.test(e)),
      ).toEqual([]);
    expect([...workerdEntries(join(data, "s0")), ...workerdEntries(join(data, "s1"))]).toContain(
      "fmt-SqlOnly/",
    );
  }, 60_000);
});
