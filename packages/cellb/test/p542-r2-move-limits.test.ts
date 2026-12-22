import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { celldR2Backend } from "../src/bindings/r2-celld.js";
import { moveCelldR2 } from "../src/bindings/r2-cluster.js";
import { memoryObjectStore, type ObjectStore } from "../src/index.js";
import { startFleetNode } from "../src/node.js";

// The move of CellB 0.29's and 0.30's R2 objects from celld's layout (`r2/<bucket>/`) into a
// workerd cluster's (`v1/services/r2/<bucket>/`, bindings/r2-cluster.ts), and what it did not
// do (statewalker/cellb.dev#542): it moved the `Cache-Control: no-cache` that 0.29's fetch added
// to its writes as the object's own, it left the uploads 0.30 had open in celld's layout, where
// nothing could complete or remove them, and a node that stalled past its lease between its
// fence and its write still wrote (bringing back an object the Worker deleted meanwhile).

const temps: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "p542-"));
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
const utf8 = new TextEncoder();
const bytes = (n: number, seed: number) => new Uint8Array(n).map((_, i) => (i * 7 + seed) % 251);
const md5 = (b: Uint8Array) => createHash("md5").update(b).digest("hex");

/** A project with R2 buckets "photos" (binding R2) and "videos" (binding V). */
function project(): string {
  const dir = temp();
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "p542",
      main: "index.js",
      compatibility_date: "2026-01-01",
      r2_buckets: [
        { binding: "R2", bucket_name: "photos" },
        { binding: "V", bucket_name: "videos" },
      ],
    }),
  );
  writeFileSync(
    join(dir, "index.js"),
    `export default {
      async fetch(request, env) {
        const url = new URL(request.url);
        const bucket = url.searchParams.get("bucket") === "videos" ? env.V : env.R2;
        const key = url.searchParams.get("key");
        if (url.pathname === "/list") return Response.json((await bucket.list()).objects.map((o) => o.key));
        const o = await bucket.get(key);
        return Response.json(o && {
          text: await o.text(),
          contentType: o.httpMetadata.contentType ?? null,
          cacheControl: o.httpMetadata.cacheControl ?? null,
        });
      },
    };`,
  );
  return dir;
}

const node = (dir: string, store: ObjectStore, log: (m: string) => void) =>
  startFleetNode({ dir, store, listen: "127.0.0.1:0", format: "workerd", clusterKey: KEY, log });
const call = async (n: Awaited<ReturnType<typeof node>>, path: string) => {
  const res = await fetch(`${n.url}${path}`);
  const text = await res.text();
  if (!res.ok) throw new Error(`${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};

/** An object of R2 bucket "photos" as CellB 0.30 wrote it, in celld's layout. */
async function old(store: ObjectStore, key: string, text: string, http: Record<string, string>) {
  const body = utf8.encode(text);
  await celldR2Backend(store, "photos").write(key, body, {
    httpMetadata: http,
    customMetadata: {},
    md5: md5(body),
  });
}

/** An upload CellB 0.30 began and left open in celld's layout, of `parts` parts. */
async function openUpload(store: ObjectStore, bucket: string, id: string, key: string, parts = 2) {
  const at = `r2-uploads/${bucket}/${id}`;
  await store.put(
    `${at}/upload.json`,
    utf8.encode(JSON.stringify({ key, httpMetadata: {}, customMetadata: {} })),
  );
  for (let n = 1; n <= parts; n++)
    await store.put(`${at}/${String(n).padStart(5, "0")}.part`, bytes(100, n));
}

describe("P542 the move of CellB 0.30's R2 objects into a workerd cluster's layout", () => {
  it("moves no `Cache-Control: no-cache` that 0.29's fetch added, and keeps one the Worker gave", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const store = memoryObjectStore();
    await old(store, "plain", "p", { contentType: "text/plain" });
    // As CellB 0.29 wrote it on S3: its fetch's `Cache-Control: no-cache` kept as the object's.
    const o = (await store.get("r2/photos/plain"))!;
    await store.put("r2/photos/plain", o.body, undefined, { ...o.attrs, cacheControl: "no-cache" });
    await old(store, "asked", "a", { contentType: "text/plain", cacheControl: "no-cache" });
    const log = vi.fn();
    const a = await node(project(), store, log);
    try {
      expect(await call(a, "/get?key=plain")).toEqual({
        text: "p",
        contentType: "text/plain",
        cacheControl: null,
      });
      expect(await call(a, "/get?key=asked")).toEqual({
        text: "a",
        contentType: "text/plain",
        cacheControl: "no-cache",
      });
    } finally {
      await a.close();
    }
    const moved = (await store.get("v1/services/r2/photos/plain"))!;
    expect(moved.attrs?.cacheControl).toBeUndefined();
    expect(JSON.parse(moved.attrs!.metadata!["workerd-r2"]).http).toEqual({
      contentType: "text/plain",
    });
    expect((await store.get("v1/services/r2/photos/asked"))!.attrs?.cacheControl).toBe("no-cache");
    expect(await store.list("r2/")).toEqual([]);
  }, 60_000);

  it("aborts the uploads 0.30 left open, of a bucket without objects too, each named in a warning", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const store = memoryObjectStore();
    await old(store, "x", "x", {});
    await openUpload(store, "photos", "u1", "big");
    await openUpload(store, "photos", "u2", "huge", 1);
    // An upload whose record is gone (a pass cut short): named by its ID alone.
    await store.put("r2-uploads/photos/u3/00001.part", bytes(10, 3));
    await openUpload(store, "videos", "v1", "movie");
    const log = vi.fn();
    const a = await node(project(), store, log);
    try {
      expect(await call(a, "/get?key=x")).toMatchObject({ text: "x" });
      expect(await call(a, "/list?bucket=videos")).toEqual([]);
    } finally {
      await a.close();
    }
    expect(await store.list("r2-uploads/")).toEqual([]);
    expect(await store.list("r2/")).toEqual([]);
    const warned = log.mock.calls.map(([m]) => String(m)).filter((m) => /upload/.test(m));
    expect(warned).toHaveLength(2);
    expect(warned.find((m) => m.includes('"photos"'))).toMatch(
      /u1 \(of "big"\), u2 \(of "huge"\), u3 CellB 0\.30 left open \(r2-uploads\/photos\/\) are aborted/,
    );
    expect(warned.find((m) => m.includes('"videos"'))).toMatch(/v1 \(of "movie"\)/);
  }, 60_000);

  it("a move cut short at any write or removal is finished by the next, losing nothing", async () => {
    const fill = async (store: ObjectStore) => {
      await old(store, "a", "A", { contentType: "text/a" });
      await old(store, "b/c", "BC", {});
      await openUpload(store, "photos", "u1", "big");
    };
    const services = (store: ObjectStore) => ({ store, prefix: "v1/services/" });
    const opts = { earlier: false, fence: async () => {} };
    // Every write and removal of a whole move: each a crash point.
    let steps = 0;
    {
      const store = memoryObjectStore();
      await fill(store);
      const counted = stepping(store, () => {
        steps++;
      });
      await moveCelldR2(counted, services(counted), "photos", opts);
    }
    expect(steps).toBe(2 + 2 + 3); // two objects written and removed; two parts and a record
    for (let crashAt = 1; crashAt <= steps; crashAt++) {
      const store = memoryObjectStore();
      await fill(store);
      let n = 0;
      const crashing = stepping(store, () => {
        if (++n === crashAt) throw new Error("crash");
      });
      await expect(moveCelldR2(crashing, services(crashing), "photos", opts)).rejects.toThrow(
        "crash",
      );
      const done = await moveCelldR2(store, services(store), "photos", opts);
      expect(done.kept, `crash at ${crashAt}`).toEqual({ both: [], refused: [], earlier: [] });
      expect(await store.list("r2/")).toEqual([]);
      expect(await store.list("r2-uploads/")).toEqual([]);
      const text = async (key: string) =>
        new TextDecoder().decode((await store.get(`v1/services/r2/photos/${key}`))?.body);
      expect([await text("a"), await text("b/c")]).toEqual(["A", "BC"]);
    }
  });

  it("writes nothing once this node's lease lapsed, and keeps an object written as it lapsed in celld's layout too", async () => {
    const store = memoryObjectStore();
    await old(store, "a", "A", {});
    await old(store, "b", "B", {});
    const services = { store, prefix: "v1/services/" };
    // The lease lapses after the fence, before the write (a node that stalled in between).
    let leased = true;
    await expect(
      moveCelldR2(store, services, "photos", {
        earlier: false,
        fence: async () => {
          leased = false;
        },
        authorized: () => leased,
      }),
    ).rejects.toThrow(/lease lapsed before "a" moved/);
    expect(await store.list("v1/services/r2/")).toEqual([]);
    expect(await store.list("r2/photos/")).toEqual(["r2/photos/a", "r2/photos/b"]);
    // It lapses while the object is written: the object stays in celld's layout too.
    leased = true;
    const lapsing: ObjectStore = {
      ...store,
      async put(key, body, cond, attrs) {
        const etag = await store.put(key, body, cond, attrs);
        leased = false;
        return etag;
      },
    };
    await expect(
      moveCelldR2(store, { store: lapsing, prefix: "v1/services/" }, "photos", {
        earlier: false,
        fence: async () => {},
        authorized: () => leased,
      }),
    ).rejects.toThrow(/lease lapsed while "a" moved/);
    expect(await store.list("v1/services/r2/")).toEqual(["v1/services/r2/photos/a"]);
    expect(await store.list("r2/photos/")).toEqual(["r2/photos/a", "r2/photos/b"]);
    // The next owner finds it in both, the same, and deletes it from celld's layout.
    const done = await moveCelldR2(store, services, "photos", {
      earlier: false,
      fence: async () => {},
      authorized: () => true,
    });
    expect(done).toMatchObject({ moved: 2, kept: { both: [], refused: [], earlier: [] } });
    expect(await store.list("r2/")).toEqual([]);
    expect(await store.list("v1/services/r2/")).toEqual([
      "v1/services/r2/photos/a",
      "v1/services/r2/photos/b",
    ]);
  });
});

/** `store`, calling `step()` before each write and removal (a crash point). */
function stepping(store: ObjectStore, step: () => void): ObjectStore {
  return {
    ...store,
    async put(key, body, cond, attrs) {
      step();
      return store.put(key, body, cond, attrs);
    },
    async delete(key) {
      step();
      return store.delete(key);
    },
  };
}
