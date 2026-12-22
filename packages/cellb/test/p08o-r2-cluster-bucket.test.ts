import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { celldR2Backend } from "../src/bindings/r2-celld.js";
import { workerdNamespaceHash } from "../src/bucket/workerd-format.js";
import { memoryObjectStore, type ObjectStore } from "../src/index.js";
import { startFleetNode } from "../src/node.js";

// R2 on a workerd cluster's bucket, as workerd keeps it (workerd v1.20261217.1, cli/project.rs
// `r2_services` when joining a cluster): workerd's R2 engine (r2.js) over a `bucket` service of
// path `r2`, the cluster's bucket below `v1/services/r2/` (cluster.rs `services`), so an object
// of R2 bucket `b` is the bucket's object `v1/services/r2/<encodeURIComponent(b)>/<key>`: its
// bytes as they are, its content headers the bucket's, and its R2 record (custom metadata,
// cacheExpiry, checksums, storage class, upload time) the user metadata `workerd-r2`, JSON
// escaped to ASCII. Every node reads what any one wrote (a real workerd node too: e2e/p11s). A
// celld fleet's bucket keeps celld's layout, `r2/<bucket>/<key>`, which celld's nodes read
// (e2e/p11f). What CellB 0.29 kept in celld's layout in a workerd cluster's bucket moves in.

const temps: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "p08o-"));
  temps.push(d);
  return d;
};
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const KEY = "k".repeat(64);
const bytes = (n: number, seed: number) => new Uint8Array(n).map((_, i) => (i * 7 + seed) % 251);
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const md5 = (b: Uint8Array) => createHash("md5").update(b).digest("hex");
const EXPIRY = 1_900_000_000_000;

/** A project reading and writing R2 bucket "photos" (binding R2), multipart uploads too. */
function project(): string {
  const dir = temp();
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "p08o",
      main: "index.js",
      compatibility_date: "2026-01-01",
      r2_buckets: [{ binding: "R2", bucket_name: "photos" }],
    }),
  );
  writeFileSync(
    join(dir, "index.js"),
    `const bytes = (n, seed) => new Uint8Array(n).map((_, i) => (i * 7 + seed) % 251);
    const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
    const described = async (o) => o && {
      size: o.size,
      etag: o.etag,
      contentType: o.httpMetadata?.contentType ?? null,
      cacheExpiry: o.httpMetadata?.cacheExpiry?.getTime() ?? null,
      custom: o.customMetadata,
      ...(typeof o.arrayBuffer === "function" && { digest: hex(await crypto.subtle.digest("SHA-256", await o.arrayBuffer())) }),
    };
    async function route(url, env) {
      const q = (name) => url.searchParams.get(name);
      const key = q("key");
      switch (url.pathname) {
        case "/put":
          return described(await env.R2.put(key, bytes(Number(q("n")), Number(q("seed"))), {
            httpMetadata: { contentType: "application/x-test", cacheExpiry: new Date(${EXPIRY}) },
            customMetadata: { n: q("n"), city: "\\u6771\\u4eac" },
          }));
        case "/get":
          return described(await env.R2.get(key));
        case "/list":
          return (await env.R2.list()).objects.map((o) => o.key);
        case "/delete":
          await env.R2.delete(key);
          return null;
        case "/begin":
          return (await env.R2.createMultipartUpload(key, {
            httpMetadata: { contentType: "text/x-parts" },
            customMetadata: { by: "parts" },
          })).uploadId;
        case "/part":
          return env.R2.resumeMultipartUpload(key, q("id"))
            .uploadPart(Number(q("part")), bytes(Number(q("n")), Number(q("seed"))));
        case "/complete":
          return described(await env.R2.resumeMultipartUpload(key, q("id"))
            .complete(JSON.parse(q("parts"))));
        case "/abort":
          await env.R2.resumeMultipartUpload(key, q("id")).abort();
          return null;
      }
      return "?";
    }
    export default {
      async fetch(request, env) {
        try {
          return Response.json(await route(new URL(request.url), env));
        } catch (e) {
          return new Response(String(e?.stack ?? e), { status: 500 });
        }
      },
    };`,
  );
  return dir;
}

const fleetNode = (
  dir: string,
  store: ObjectStore,
  format: "celld" | "workerd",
  log?: (m: string) => void,
) =>
  startFleetNode({
    dir,
    store,
    listen: "127.0.0.1:0",
    format,
    ...(format === "workerd" ? { clusterKey: KEY } : {}),
    ...(log && { log }),
  });
type Node = Awaited<ReturnType<typeof fleetNode>>;

const call = async (node: Node, path: string) => {
  const res = await fetch(`${node.url}${path}`);
  const text = await res.text();
  if (!res.ok) throw new Error(`${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};

/** What `/get` answers of an object of `n` bytes of `seed` that `/put` wrote. */
const put = (n: number, seed: number) => ({
  size: n,
  etag: md5(bytes(n, seed)),
  contentType: "application/x-test",
  cacheExpiry: EXPIRY,
  custom: { n: String(n), city: "東京" },
  digest: sha256(bytes(n, seed)),
});

/** The directory of the cells that move CellB 0.29's R2 objects (one per R2 bucket). */
const moverCells = async (store: ObjectStore) =>
  store.list(`v1/do/${await workerdNamespaceHash("CellbR2Move")}/`);

describe("P08o R2 on a workerd cluster's bucket", () => {
  it("each object below `v1/services/r2/<bucket>/`, with workerd's record; every node reads it", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const dir = project();
    const store = memoryObjectStore();
    const [a, b] = await Promise.all([
      fleetNode(dir, store, "workerd"),
      fleetNode(dir, store, "workerd"),
    ]);
    try {
      // Written on one node, read on the other; the etag is the bytes' MD5, as workerd's.
      expect(await call(a, "/put?key=photo&n=1000&seed=1")).toEqual({
        ...put(1000, 1),
        digest: undefined,
      });
      expect(await call(b, "/get?key=photo")).toEqual(put(1000, 1));
      expect(await call(b, "/list")).toEqual(["photo"]);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
    expect(await store.list("r2/")).toEqual([]);
    expect(await store.list("v1/services/r2/")).toEqual(["v1/services/r2/photos/photo"]);
    const stored = (await store.get("v1/services/r2/photos/photo"))!;
    expect(sha256(stored.body)).toBe(sha256(bytes(1000, 1)));
    expect(stored.attrs?.contentType).toBe("application/x-test");
    expect(Object.keys(stored.attrs?.metadata ?? {})).toEqual(["workerd-r2"]);
    const raw = stored.attrs!.metadata!["workerd-r2"];
    // r2.js's record: escaped to ASCII, in r2.js's field order.
    expect(raw).toContain("\\u6771\\u4eac");
    const record = JSON.parse(raw);
    expect(Object.keys(record)).toEqual([
      "custom",
      "http",
      "checksums",
      "storageClass",
      "uploaded",
    ]);
    expect(record).toEqual({
      custom: { n: "1000", city: "東京" },
      http: { contentType: "application/x-test", cacheExpiry: EXPIRY },
      checksums: {},
      storageClass: "Standard",
      uploaded: expect.any(Number),
    });
    // A node that comes later reads it too, and deletes it for every node.
    const c = await fleetNode(dir, store, "workerd");
    try {
      expect(await call(c, "/get?key=photo")).toEqual(put(1000, 1));
      await call(c, "/delete?key=photo");
      expect(await call(c, "/get?key=photo")).toBeNull();
    } finally {
      await c.close();
    }
    expect(await store.list("v1/services/r2/")).toEqual([]);
    // Nothing of CellB 0.29's to move: no mover.
    expect(await moverCells(store)).toEqual([]);
  }, 60_000);

  it("a multipart upload begun on one node goes on, and completes, on another", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const dir = project();
    const store = memoryObjectStore();
    const [a, b] = await Promise.all([
      fleetNode(dir, store, "workerd"),
      fleetNode(dir, store, "workerd"),
    ]);
    try {
      const id = await call(a, "/begin?key=big");
      const p1 = await call(b, `/part?key=big&id=${id}&part=1&n=${5 << 20}&seed=2`);
      const p2 = await call(a, `/part?key=big&id=${id}&part=2&n=${1 << 20}&seed=3`);
      expect([p1, p2]).toEqual([
        { partNumber: 1, etag: md5(bytes(5 << 20, 2)) },
        { partNumber: 2, etag: md5(bytes(1 << 20, 3)) },
      ]);
      const whole = new Uint8Array(6 << 20);
      whole.set(bytes(5 << 20, 2));
      whole.set(bytes(1 << 20, 3), 5 << 20);
      // S3's etag of a multipart object: the MD5 of the parts' MD5s, and their count.
      const etag = `${createHash("md5")
        .update(Buffer.from(p1.etag + p2.etag, "hex"))
        .digest("hex")}-2`;
      const parts = encodeURIComponent(JSON.stringify([p1, p2]));
      expect(await call(b, `/complete?key=big&id=${id}&parts=${parts}`)).toEqual({
        size: 6 << 20,
        etag,
        contentType: "text/x-parts",
        cacheExpiry: null,
        custom: { by: "parts" },
      });
      expect(await call(a, "/get?key=big")).toEqual({
        size: 6 << 20,
        etag,
        contentType: "text/x-parts",
        cacheExpiry: null,
        custom: { by: "parts" },
        digest: sha256(whole),
      });
      // An upload aborted on another node is gone for every node.
      const other = await call(a, "/begin?key=gone");
      await call(b, `/part?key=gone&id=${other}&part=1&n=100&seed=4`);
      await call(b, `/abort?key=gone&id=${other}`);
      await expect(call(a, `/part?key=gone&id=${other}&part=2&n=100&seed=4`)).rejects.toThrow(
        /NoSuchUpload|upload/i,
      );
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
    // One object, and nothing left of the uploads.
    expect(await store.list("v1/services/r2/")).toEqual(["v1/services/r2/photos/big"]);
    expect(await store.list("v1/services/r2.uploads/")).toEqual([]);
  }, 60_000);

  it("a put over 8 MiB: one object, read on another node", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const dir = project();
    const store = memoryObjectStore();
    const a = await fleetNode(dir, store, "workerd");
    try {
      await call(a, `/put?key=huge&n=${9 << 20}&seed=5`);
    } finally {
      await a.close();
    }
    const b = await fleetNode(dir, store, "workerd");
    try {
      expect(await call(b, "/get?key=huge")).toEqual(put(9 << 20, 5));
    } finally {
      await b.close();
    }
    expect(await store.list("v1/services/r2/")).toEqual(["v1/services/r2/photos/huge"]);
  }, 60_000);

  it("a celld fleet keeps celld's layout, which celld's nodes read", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const dir = project();
    const store = memoryObjectStore();
    const a = await fleetNode(dir, store, "celld");
    try {
      await call(a, "/put?key=photo&n=1000&seed=1");
    } finally {
      await a.close();
    }
    expect(await store.list("r2/")).toEqual(["r2/photos/photo"]);
    expect(Object.keys((await store.get("r2/photos/photo"))!.attrs?.metadata ?? {})).toEqual([
      "celld-r2",
    ]);
    expect(await store.list("services/r2/")).toEqual([]);
  }, 60_000);
});

describe("P08o R2 objects CellB 0.29 kept in a workerd cluster's bucket", () => {
  /** Objects of R2 bucket "photos" as CellB 0.29 wrote them on any bucket: celld's layout. */
  async function old029(store: ObjectStore, keys: string[], seed = 10) {
    const r2 = celldR2Backend(store, "photos");
    for (const [i, key] of keys.entries()) {
      const b = bytes(1000 + i, seed + i);
      await r2.write(key, b, {
        httpMetadata: { contentType: "application/x-test", cacheExpiry: new Date(EXPIRY) },
        customMetadata: { n: String(1000 + i), city: "東京" },
        md5: md5(b),
      });
    }
  }
  /** What `/get` reads of `old029`'s `i`-th object. */
  const read029 = (i: number, seed = 10) => ({ ...put(1000 + i, seed + i) });

  it("move into workerd's layout on first open, once, by one node; no node reads them half moved", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const dir = project();
    const inner = memoryObjectStore();
    const keys = ["a", "b/c", "d e", "東京", "z"];
    await old029(inner, keys);
    // One more an R2 client that is not CellB wrote: its user metadata is its customMetadata.
    await inner.put("r2/photos/tool", bytes(10, 1), undefined, {
      contentType: "text/plain",
      metadata: { who: "tool" },
    });
    // Each write into the new layout slowed down, and counted.
    const writes = new Map<string, number>();
    const store: ObjectStore = {
      ...inner,
      async put(key, body, cond, attrs) {
        if (key.startsWith("v1/services/r2/")) {
          writes.set(key, (writes.get(key) ?? 0) + 1);
          await new Promise((r) => setTimeout(r, 100));
        }
        return inner.put(key, body, cond, attrs);
      },
    };
    const log = vi.fn();
    // Two nodes starting at once: one moves, the other's calls wait for the move too.
    const [a, b] = await Promise.all([
      fleetNode(dir, store, "workerd", log),
      fleetNode(dir, store, "workerd", log),
    ]);
    try {
      const all = [...keys, "tool"].sort();
      const [listA, listB] = await Promise.all([call(a, "/list"), call(b, "/list")]);
      expect(listA).toEqual(all);
      expect(listB).toEqual(all);
      for (const [i, key] of keys.entries()) {
        expect(await call(a, `/get?key=${encodeURIComponent(key)}`), key).toEqual(read029(i));
        expect(await call(b, `/get?key=${encodeURIComponent(key)}`), key).toEqual(read029(i));
      }
      expect(await call(b, "/get?key=tool")).toMatchObject({
        size: 10,
        contentType: "text/plain",
        custom: { who: "tool" },
        digest: sha256(bytes(10, 1)),
      });
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
    // Each object written once into workerd's layout, and gone from celld's.
    expect(Object.fromEntries(writes)).toEqual(
      Object.fromEntries([...keys, "tool"].map((k) => [`v1/services/r2/photos/${k}`, 1])),
    );
    expect(await inner.list("r2/")).toEqual([]);
    const record = JSON.parse(
      (await inner.get("v1/services/r2/photos/a"))!.attrs!.metadata!["workerd-r2"],
    );
    expect(record).toEqual({
      custom: { n: "1000", city: "東京" },
      http: { contentType: "application/x-test", cacheExpiry: EXPIRY },
      checksums: {},
      storageClass: "Standard",
      uploaded: expect.any(Number),
    });
    // One mover, for the one R2 bucket; nothing warned.
    expect(new Set((await moverCells(inner)).map((k) => k.split("/")[3])).size).toBe(1);
    expect(log.mock.calls.filter(([m]) => /R2/.test(m))).toEqual([]);
    // A later start lists nothing in celld's layout, and asks no mover.
    const c = await fleetNode(dir, inner, "workerd");
    try {
      expect(await call(c, "/list")).toEqual([...keys, "tool"].sort());
    } finally {
      await c.close();
    }
  }, 60_000);

  it("one in both layouts stays where it is, named in a warning; the newer is read; and once the move is done, never again", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const dir = project();
    const store = memoryObjectStore();
    const a = await fleetNode(dir, store, "workerd");
    try {
      await call(a, "/put?key=x&n=500&seed=7");
    } finally {
      await a.close();
    }
    await old029(store, ["x", "y"]);
    const log = vi.fn();
    const b = await fleetNode(dir, store, "workerd", log);
    try {
      expect(await call(b, "/get?key=x")).toEqual(put(500, 7));
      expect(await call(b, "/get?key=y")).toEqual(read029(1));
      await call(b, "/delete?key=x");
    } finally {
      await b.close();
    }
    const warned = log.mock.calls.map(([m]) => m).filter((m) => /R2/.test(m));
    expect(warned).toEqual([expect.stringMatching(/"photos"[\s\S]*"x"[\s\S]*r2\/photos\//)]);
    expect(await store.list("r2/")).toEqual(["r2/photos/x"]);
    // The next start does not move it over the delete: x stays deleted, and is named again.
    const log2 = vi.fn();
    const c = await fleetNode(dir, store, "workerd", log2);
    try {
      expect(await call(c, "/get?key=x")).toBeNull();
      expect(await call(c, "/list")).toEqual(["y"]);
    } finally {
      await c.close();
    }
    expect(log2.mock.calls.map(([m]) => m).filter((m) => /R2/.test(m))).toEqual([
      expect.stringMatching(/"photos"[\s\S]*"x"/),
    ]);
    expect(await store.list("r2/")).toEqual(["r2/photos/x"]);
  }, 60_000);
});
