import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { workerdNamespaceHash } from "../src/bucket/workerd-format.js";
import { memoryObjectStore, type ObjectStore, workerdBucket } from "../src/index.js";
import { loadProject, startFleetNode, startProjectShards } from "../src/node.js";

// KV values over 64 KiB on a bucket, as a workerd cluster keeps them (workerd v1.20261217.1,
// cli/project.rs `kv_services` when joining a cluster): kv.js's `BLOBS` is a `bucket` service of
// path `kv`, the cluster's bucket below `services/kv/` (cluster.rs `services`, under the
// cluster's own `v1/`), so a blob is the object `v1/services/kv/<namespace object id>/b/<64 hex>`,
// the value's bytes as they are, which every node reads (where a real workerd node reads it:
// e2e/p11s); `BLOB_CACHE` is the node's own disk `<state>/kv/blob-cache`; `CLUSTERED` is true.
// cli/wrangler-test.rs `a_project_in_a_cluster_keeps_kv_blobs_in_the_bucket`. A celld fleet's
// bucket keeps them below `services/kv/` (a `v1/` would make it read as workerd's layout).

/** Where each bucket kind keeps KV's blobs. */
const KV_BLOBS = { celld: "services/kv/", workerd: "v1/services/kv/" } as const;

const temps: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "p08n-"));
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
const bytes = (n: number) => new Uint8Array(n).map((_, i) => (i * 7 + n) % 251);
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const written = (n: number) => ({ size: n, digest: sha256(bytes(n)), metadata: { n } });

/** A project writing (`/put?key=&n=`) and reading (`/get?key=`) values of `n` bytes in KV. */
function project(): string {
  const dir = temp();
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "blobs",
      main: "index.js",
      compatibility_date: "2026-01-01",
      kv_namespaces: [{ binding: "KV", id: "kv-1" }],
    }),
  );
  writeFileSync(
    join(dir, "index.js"),
    `const bytes = (n) => new Uint8Array(n).map((_, i) => (i * 7 + n) % 251);
    const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
    export default {
      async fetch(request, env) {
        const url = new URL(request.url);
        const key = url.searchParams.get("key");
        if (url.pathname === "/put") {
          const n = Number(url.searchParams.get("n"));
          await env.KV.put(key, bytes(n), { metadata: { n } });
          return new Response("ok");
        }
        const { value, metadata } = await env.KV.getWithMetadata(key, "arrayBuffer");
        if (value === null) return Response.json(null);
        const digest = hex(await crypto.subtle.digest("SHA-256", value));
        return Response.json({ size: value.byteLength, digest, metadata });
      },
    };`,
  );
  return dir;
}

const fleetNode = (dir: string, store: ObjectStore, format: "celld" | "workerd") =>
  startFleetNode({
    dir,
    store,
    listen: "127.0.0.1:0",
    format,
    ...(format === "workerd" ? { clusterKey: KEY } : {}),
  });

const ok = async (r: Promise<Response>) => {
  const res = await r;
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text}`);
  return text;
};

/** The id of the KV namespace's object, from its objects in the bucket. */
async function namespaceObjectId(store: ObjectStore, format: "celld" | "workerd") {
  if (format === "workerd") {
    const ns = await workerdNamespaceHash("KVNamespace");
    const ids = new Set((await store.list(`v1/do/${ns}/`)).map((k) => k.split("/")[3]));
    return [...ids];
  }
  const ids = new Set(
    (await store.list("cells/workerd-state:kv:KVNamespace:")).map(
      (k) => /^cells\/workerd-state:kv:KVNamespace:([0-9a-f]{64})\//.exec(k)?.[1],
    ),
  );
  return [...ids];
}

describe("P08n KV values over 64 KiB on a bucket", () => {
  for (const format of ["celld", "workerd"] as const)
    it(`a ${format === "celld" ? "celld fleet" : "workerd cluster"}: in the bucket, where workerd's cluster keeps them; every node reads them, after their writer is gone too`, async () => {
      vi.stubEnv("CELLB_STORAGE_FORMAT", "");
      const dir = project();
      const store = memoryObjectStore();
      const a = await fleetNode(dir, store, format);
      let b: Awaited<ReturnType<typeof fleetNode>> | undefined;
      let c: Awaited<ReturnType<typeof fleetNode>> | undefined;
      try {
        await ok(fetch(`${a.url}/put?key=big&n=100000`));
        // Another node's Worker reads the value itself, from the bucket.
        b = await fleetNode(dir, store, format);
        expect(JSON.parse(await ok(fetch(`${b.url}/get?key=big`)))).toEqual(written(100_000));
        // The writer goes, with its own files: the namespace moves, and its value stays.
        await a.close();
        await b.close();
        b = undefined;
        c = await fleetNode(dir, store, format);
        expect(JSON.parse(await ok(fetch(`${c.url}/get?key=big`)))).toEqual(written(100_000));
      } finally {
        await a.close().catch(() => {});
        await b?.close();
        await c?.close();
      }
      // One object per value: `<services>kv/<the namespace object's id>/b/<64 hex>`, its bytes.
      const blobs = await store.list(KV_BLOBS[format]);
      expect(blobs).toHaveLength(1);
      const [id, b_, name] = blobs[0].slice(KV_BLOBS[format].length).split("/");
      expect(await namespaceObjectId(store, format)).toEqual([id]);
      expect([b_, name]).toEqual(["b", expect.stringMatching(/^[0-9a-f]{64}$/)]);
      const stored = await store.get(blobs[0]);
      expect(sha256(stored!.body)).toBe(sha256(bytes(100_000)));
      expect(stored!.attrs?.metadata ?? {}).toEqual({});
    }, 60_000);

  it("a value over 8 MiB (the bucket service's part): one object, read on another node", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const dir = project();
    const store = memoryObjectStore();
    const a = await fleetNode(dir, store, "workerd");
    try {
      await ok(fetch(`${a.url}/put?key=huge&n=${9 << 20}`));
    } finally {
      await a.close();
    }
    const b = await fleetNode(dir, store, "workerd");
    try {
      expect(JSON.parse(await ok(fetch(`${b.url}/get?key=huge`)))).toEqual(written(9 << 20));
    } finally {
      await b.close();
    }
    const blobs = await store.list(KV_BLOBS.workerd);
    expect(blobs).toHaveLength(1);
    expect((await store.get(blobs[0]))!.body.byteLength).toBe(9 << 20);
  }, 60_000);

  it("a node's data directory: the blobs it reads cached in `kv/blob-cache/`, no `kv/blobs/`", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const dir = project();
    const store = memoryObjectStore();
    const data = temp();
    const p = await loadProject(dir, {
      data,
      bucket: workerdBucket(store, { node: "n1", scriptName: "blobs" }),
    });
    try {
      await ok(p.fetch(new Request("http://x/put?key=big&n=100000")));
      expect(JSON.parse(await ok(p.fetch(new Request("http://x/get?key=big"))))).toEqual(
        written(100_000),
      );
    } finally {
      await p.close();
    }
    expect(existsSync(join(data, "kv", "blobs"))).toBe(false);
    const [blob] = await store.list(KV_BLOBS.workerd);
    // kv.js's cache: `c/<this process's generation>/<the blob's path>`.
    const cached = readdirSync(join(data, "kv", "blob-cache"), {
      recursive: true,
      encoding: "utf8",
    })
      .filter((f) => /^c\/[0-9a-f]{16}\/[0-9a-f]{64}\/b\/[0-9a-f]{64}$/.test(f))
      .map((f) => f.split("/").slice(2).join("/"));
    expect(cached).toEqual([blob.slice(KV_BLOBS.workerd.length)]);
  }, 60_000);

  for (const format of ["celld", "workerd"] as const)
    it(`a ${format === "celld" ? "celld fleet" : "workerd cluster"} node's data directory: its blob cache is there, as a workerd node's disk (not its memory)`, async () => {
      vi.stubEnv("CELLB_STORAGE_FORMAT", "");
      const dir = project();
      const store = memoryObjectStore();
      const data = temp();
      const a = await startFleetNode({
        dir,
        store,
        listen: "127.0.0.1:0",
        format,
        data,
        ...(format === "workerd" ? { clusterKey: KEY } : {}),
      });
      try {
        await ok(fetch(`${a.url}/put?key=big&n=100000`));
        expect(JSON.parse(await ok(fetch(`${a.url}/get?key=big`)))).toEqual(written(100_000));
      } finally {
        await a.close();
      }
      const [blob] = await store.list(KV_BLOBS[format]);
      const cached = readdirSync(join(data, "kv", "blob-cache"), {
        recursive: true,
        encoding: "utf8",
      })
        .filter((f) => /^c\/[0-9a-f]{16}\/[0-9a-f]{64}\/b\/[0-9a-f]{64}$/.test(f))
        .map((f) => f.split("/").slice(2).join("/"));
      expect(cached).toEqual([blob.slice(KV_BLOBS[format].length)]);
      expect(existsSync(join(data, "kv", "blobs"))).toBe(false);
    }, 60_000);

  it("workerd's cluster semantics: a node keeps what it read for the read's cacheTtl", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const dir = project();
    const store = memoryObjectStore();
    const [a, b] = await Promise.all([
      fleetNode(dir, store, "workerd"),
      fleetNode(dir, store, "workerd"),
    ]);
    try {
      // b reads the key before a writes it: b answers its miss until the miss's time is out
      // (kv.js keeps rows and misses per process in a cluster, which only its own writes update).
      expect(JSON.parse(await ok(fetch(`${b.url}/get?key=k`)))).toBeNull();
      await ok(fetch(`${a.url}/put?key=k&n=3`));
      expect(JSON.parse(await ok(fetch(`${a.url}/get?key=k`)))).toEqual(written(3));
      expect(JSON.parse(await ok(fetch(`${b.url}/get?key=k`)))).toBeNull();
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  }, 60_000);
});

describe("P08n KV values over 64 KiB in the threads' shared LTX log", () => {
  it("written through one thread, read through every one: in the shared files", async () => {
    vi.stubEnv("CELLB_STORAGE_FORMAT", "");
    const dir = project();
    const files = new MemFilesApi();
    const app = await startProjectShards({ shards: 2, dir, files });
    try {
      await ok(app.fetch(new Request("http://x/put?key=big&n=100000")));
      // Ingress goes round robin: each thread reads it.
      for (let i = 0; i < 4; i++)
        expect(JSON.parse(await ok(app.fetch(new Request("http://x/get?key=big"))))).toEqual(
          written(100_000),
        );
    } finally {
      await app.close();
    }
    const blobs: string[] = [];
    for await (const f of files.list("/services/kv", { recursive: true }))
      if (f.kind === "file") blobs.push(f.path);
    expect(blobs).toEqual([
      expect.stringMatching(/^\/services\/kv\/[0-9a-f]{64}\/b\/[0-9a-f]{64}$/),
    ]);
  }, 60_000);
});
