import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { NodeFilesApi } from "@statewalker/webrun-files-node";
import { afterAll, describe, expect, it } from "vitest";
import { adoptCacheEntries, CacheDirectory, entryName } from "../src/bindings/cache-directory.js";
import { workerdR2 } from "../src/bindings/r2-workerd.js";
import { startProjectShards } from "../src/node.js";

// The threads of `startProjectShards` share R2's store and the Cache API's entries, kept by the
// main thread, as a multithreaded workerd keeps its local `bucket` and cache services on its
// coordinator thread (server/config.rs `cluster_services`: "Keep every cache service ... on the
// coordinator so concurrent worker threads never race on disk expiry/rename/unlink"). Before,
// each thread kept its own (statewalker/cellb.dev#540, #565): ingress goes round robin, so a
// read through another thread than the put's missed.

const temps: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "p540-"));
  temps.push(d);
  return d;
};
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

function project(): string {
  const dir = temp();
  writeFileSync(
    join(dir, "index.js"),
    `export default {
      async fetch(request, env) {
        const url = new URL(request.url);
        const q = (k) => url.searchParams.get(k);
        switch (url.pathname) {
          case "/r2/put":
            await env.R2.put(q("key"), q("value"), {
              httpMetadata: { contentType: "text/x-p540" },
              customMetadata: { by: "p540" },
            });
            return Response.json({ ok: true });
          case "/r2/get": {
            const o = await env.R2.get(q("key"));
            return Response.json(
              o && {
                value: await o.text(),
                type: o.httpMetadata.contentType,
                meta: o.customMetadata,
              },
            );
          }
          case "/r2/list":
            return Response.json((await env.R2.list()).objects.map((o) => o.key));
          case "/cache/put":
            await caches.default.put(
              q("url"),
              new Response(q("value"), { headers: { "cache-control": "max-age=3600" } }),
            );
            return Response.json({ ok: true });
          case "/cache/get": {
            const r = await caches.default.match(q("url"));
            return Response.json(r && (await r.text()));
          }
        }
        return new Response("not found", { status: 404 });
      },
    };`,
  );
  writeFileSync(
    join(dir, "wrangler.json"),
    JSON.stringify({
      name: "p540",
      main: "index.js",
      compatibility_date: "2026-10-01",
      r2_buckets: [{ binding: "R2", bucket_name: "photos" }],
    }),
  );
  return dir;
}

type Shards = Awaited<ReturnType<typeof startProjectShards>>;
const json = async (app: Shards, path: string) => {
  const r = await app.fetch(new Request(`http://x${path}`));
  const text = await r.text();
  if (!r.ok) throw new Error(`${path}: ${r.status} ${text}`);
  return JSON.parse(text);
};
/** What a read through each of `n` threads gives (ingress goes round robin). */
const throughEvery = async (app: Shards, n: number, path: string) => {
  const out: unknown[] = [];
  for (let i = 0; i < n; i++) out.push(await json(app, path));
  return out;
};

describe("P540 the threads of startProjectShards share R2 and the Cache API", () => {
  for (const kind of ["files", "data", "files and data", "memory"] as const) {
    it(`an R2 object and a cache entry put through one thread, read through every thread (${kind})`, async () => {
      const dir = project();
      const files = kind.includes("files") ? new MemFilesApi() : undefined;
      const data = kind.includes("data") ? temp() : undefined;
      const app = await startProjectShards({ shards: 3, dir, files, data });
      try {
        await json(app, "/r2/put?key=k&value=v1");
        await json(app, "/cache/put?url=http://c/a&value=cached");
        expect(await throughEvery(app, 3, "/r2/get?key=k")).toEqual(
          Array(3).fill({ value: "v1", type: "text/x-p540", meta: { by: "p540" } }),
        );
        expect(await throughEvery(app, 3, "/r2/list")).toEqual(Array(3).fill(["k"]));
        expect(await throughEvery(app, 3, "/cache/get?url=http://c/a")).toEqual(
          Array(3).fill("cached"),
        );
      } finally {
        await app.close();
      }
      if (!files) return;
      // A later run, with another thread count, reads them where this one left them.
      const again = await startProjectShards({ shards: 2, dir, files, data });
      try {
        expect(await throughEvery(again, 2, "/r2/get?key=k")).toEqual(
          Array(2).fill({ value: "v1", type: "text/x-p540", meta: { by: "p540" } }),
        );
        expect(await throughEvery(again, 2, "/cache/get?url=http://c/a")).toEqual(
          Array(2).fill("cached"),
        );
      } finally {
        await again.close();
      }
    }, 120_000);
  }

  it("a data directory's R2 objects survive a restart, where workerd serve keeps them", async () => {
    const dir = project();
    const data = temp();
    const app = await startProjectShards({ shards: 2, dir, data });
    try {
      await json(app, "/r2/put?key=k&value=kept");
      await json(app, "/cache/put?url=http://c/a&value=cached");
    } finally {
      await app.close();
    }
    // Without `files` the data directory keeps its thread count; its R2 store is `<data>/r2/`.
    expect(existsSync(join(data, "r2", "objects"))).toBe(true);
    const again = await startProjectShards({ shards: 2, dir, data });
    try {
      expect(await throughEvery(again, 2, "/r2/get?key=k")).toEqual(
        Array(2).fill({ value: "kept", type: "text/x-p540", meta: { by: "p540" } }),
      );
      expect(await throughEvery(again, 2, "/cache/get?url=http://c/a")).toEqual(
        Array(2).fill("cached"),
      );
    } finally {
      await again.close();
    }
  }, 120_000);
});

/** An R2 store as a thread of CellB 0.30 kept it, in `<data>/s<i>/files/r2/`, with `objects`. */
async function threadStore(data: string, i: number, objects: Record<string, string>) {
  const files = new NodeFilesApi({ rootDir: join(data, `s${i}`, "files") });
  mkdirSync(join(data, `s${i}`, "files"), { recursive: true });
  const store = workerdR2(files).store;
  await store.open();
  for (const [key, value] of Object.entries(objects))
    await store.write(
      `photos/${key}`,
      new TextEncoder().encode(value),
      undefined,
      { "content-type": "text/x-p540" },
      [["by", `s${i}`]],
    );
  return store;
}

describe("P540 the R2 objects and cache entries each thread kept move to the main thread's", () => {
  it("every object moves, the newest of a key several threads kept, and the threads' copies go", async () => {
    const dir = project();
    const data = temp();
    const files = new MemFilesApi();
    await threadStore(data, 0, { a: "a from s0", both: "older" });
    await new Promise((r) => setTimeout(r, 5));
    await threadStore(data, 1, { b: "b from s1", both: "newer" });
    // One more thread than this run has: its objects move too.
    await threadStore(data, 2, { c: "c from s2" });
    const app = await startProjectShards({ shards: 2, dir, files, data });
    try {
      expect(await json(app, "/r2/list")).toEqual(["a", "b", "both", "c"]);
      for (const [key, value, by] of [
        ["a", "a from s0", "s0"],
        ["b", "b from s1", "s1"],
        ["both", "newer", "s1"],
        ["c", "c from s2", "s2"],
      ])
        expect(await throughEvery(app, 2, `/r2/get?key=${key}`)).toEqual(
          Array(2).fill({ value, type: "text/x-p540", meta: { by } }),
        );
    } finally {
      await app.close();
    }
    for (const i of [0, 1, 2]) expect(existsSync(join(data, `s${i}`, "files", "r2"))).toBe(false);
  }, 120_000);

  it("a move cut short at any step is finished by the next start, losing nothing", async () => {
    const dir = project();
    // Every step of a move that writes or removes: each a crash point.
    let steps = 0;
    {
      const data = temp();
      await threadStore(data, 0, { a: "a0", both: "older" });
      await new Promise((r) => setTimeout(r, 5));
      await threadStore(data, 1, { b: "b1", both: "newer" });
      const counting = countingFiles(new MemFilesApi(), () => {
        steps++;
      });
      const target = workerdR2(counting, "/services/r2").store;
      const before = steps;
      for (const i of [0, 1])
        await target.adopt(
          workerdR2(
            countingFiles(new NodeFilesApi({ rootDir: join(data, `s${i}`, "files") }), () => {
              steps++;
            }),
          ).store,
        );
      steps -= before;
    }
    expect(steps).toBeGreaterThan(10);
    for (let crashAt = 1; crashAt <= steps; crashAt++) {
      const data = temp();
      await threadStore(data, 0, { a: "a0", both: "older" });
      await new Promise((r) => setTimeout(r, 5));
      await threadStore(data, 1, { b: "b1", both: "newer" });
      const files = new MemFilesApi();
      // The first move stops (as a crash) at its `crashAt`-th write or removal.
      let n = 0;
      const crash = () => {
        if (++n === crashAt) throw new Error("crash");
      };
      const target = workerdR2(countingFiles(files, crash), "/services/r2").store;
      await expect(
        (async () => {
          for (const i of [0, 1])
            await target.adopt(
              workerdR2(
                countingFiles(new NodeFilesApi({ rootDir: join(data, `s${i}`, "files") }), crash),
              ).store,
            );
        })(),
      ).rejects.toThrow("crash");
      // The next start finishes it.
      const app = await startProjectShards({ shards: 2, dir, files, data });
      try {
        expect(await json(app, "/r2/list")).toEqual(["a", "b", "both"]);
        expect(
          [
            await json(app, "/r2/get?key=a"),
            await json(app, "/r2/get?key=b"),
            await json(app, "/r2/get?key=both"),
          ].map((o) => o.value),
        ).toEqual(["a0", "b1", "newer"]);
      } finally {
        await app.close();
      }
      for (const i of [0, 1]) expect(existsSync(join(data, `s${i}`, "files", "r2"))).toBe(false);
    }
  }, 600_000);

  it("the cache entries each thread kept move in, and the threads' caches go", async () => {
    const dir = project();
    const data = temp();
    // A run of CellB 0.30: each thread's cache in its `<data>/s<i>/files/cache/`.
    const files = new MemFilesApi();
    const app = await startProjectShards({ shards: 2, dir, files, data });
    try {
      await json(app, "/cache/put?url=http://c/a&value=shared");
    } finally {
      await app.close();
    }
    // An entry a thread kept: the same file as the shared cache's, moved back where 0.30 kept it.
    const entries = readdirSync(join(data, "s0"), { withFileTypes: true });
    expect(entries.some((e) => e.name === "files")).toBe(true);
    const shared: string[] = [];
    for await (const f of files.list("/cache", { recursive: true }))
      if (f.kind === "file") shared.push(f.path);
    expect(shared).toHaveLength(1);
    const own = new NodeFilesApi({ rootDir: join(data, "s0", "files") });
    await own.write(shared[0], files.read(shared[0]));
    await files.remove("/cache");
    const again = await startProjectShards({ shards: 2, dir, files, data });
    try {
      expect(await throughEvery(again, 2, "/cache/get?url=http://c/a")).toEqual(
        Array(2).fill("shared"),
      );
    } finally {
      await again.close();
    }
    expect(existsSync(join(data, "s0", "files", "cache"))).toBe(false);
  }, 120_000);
});

/** A cache entry as a thread of CellB 0.30 kept it, in `<data>/s<i>/files/cache/`. */
async function threadCacheEntry(data: string, i: number, url: string, body: string) {
  mkdirSync(join(data, `s${i}`, "files"), { recursive: true });
  const files = new NodeFilesApi({ rootDir: join(data, `s${i}`, "files") });
  const utf8 = new TextEncoder();
  const payload = `HTTP/1.1 200 OK\r\ncache-control: max-age=3600\r\ncontent-length: ${utf8.encode(body).length}\r\n\r\n${body}`;
  const status = await new CacheDirectory(files, { root: "/cache" }).put(
    entryName(new Uint8Array(0), utf8.encode(url)),
    (async function* () {
      yield utf8.encode(payload);
    })(),
  );
  expect(status).toBe(204);
}

describe("P540 the cache entries each thread kept move in, crash-safe", () => {
  it("a move cut short at any step is finished by the next start", async () => {
    const dir = project();
    const entries = async (data: string) => {
      await threadCacheEntry(data, 0, "http://c/a", "a from s0");
      await threadCacheEntry(data, 1, "http://c/b", "b from s1");
      await threadCacheEntry(data, 0, "http://c/both", "both from s0");
      await threadCacheEntry(data, 1, "http://c/both", "both from s1");
    };
    let steps = 0;
    {
      const data = temp();
      await entries(data);
      const into = countingFiles(new MemFilesApi(), () => {
        steps++;
      });
      for (const i of [0, 1]) {
        const own = countingFiles(
          new NodeFilesApi({ rootDir: join(data, `s${i}`, "files") }),
          () => {
            steps++;
          },
        );
        await adoptCacheEntries(own, "/cache", into, "/cache");
      }
    }
    expect(steps).toBeGreaterThan(5);
    for (let crashAt = 1; crashAt <= steps; crashAt++) {
      const data = temp();
      await entries(data);
      const files = new MemFilesApi();
      let n = 0;
      const crash = () => {
        if (++n === crashAt) throw new Error("crash");
      };
      await expect(
        (async () => {
          for (const i of [0, 1]) {
            const own = countingFiles(
              new NodeFilesApi({ rootDir: join(data, `s${i}`, "files") }),
              crash,
            );
            await adoptCacheEntries(own, "/cache", countingFiles(files, crash), "/cache");
          }
        })(),
      ).rejects.toThrow("crash");
      const app = await startProjectShards({ shards: 2, dir, files, data });
      try {
        expect(await json(app, "/cache/get?url=http://c/a")).toBe("a from s0");
        expect(await json(app, "/cache/get?url=http://c/b")).toBe("b from s1");
        expect(["both from s0", "both from s1"]).toContain(
          await json(app, "/cache/get?url=http://c/both"),
        );
      } finally {
        await app.close();
      }
      for (const i of [0, 1]) expect(existsSync(join(data, `s${i}`, "files", "cache"))).toBe(false);
    }
  }, 600_000);
});

/**
 * `files`, calling `step()` before each call that writes, moves or removes (a crash point), but
 * the store lock's own file (store-lock.ts, whose stale file a waiter takes over).
 */
function countingFiles<F extends object>(files: F, step: () => void): F {
  return new Proxy(files, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      if (["write", "move", "remove", "mkdir", "copy"].includes(String(prop)))
        return (...args: unknown[]) => {
          if (!String(args[0]).endsWith("/tmp/lock")) step();
          return v.apply(target, args);
        };
      return v.bind(target);
    },
  });
}
