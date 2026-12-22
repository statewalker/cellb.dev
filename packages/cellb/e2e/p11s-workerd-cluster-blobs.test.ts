import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { s3ObjectStore } from "../src/index.js";
import { BUCKET, cellb, clusterKey, ENDPOINT, enabled, KEYS, workerd } from "./workerd-interop.js";

// KV's values over 64 KiB and R2's objects in a workerd cluster's bucket, as workerd
// v1.20261217.1 keeps them (cli/project.rs `kv_services`, `r2_services`): each service's `BLOBS`
// is a `bucket` service of the cluster's bucket (cluster.rs `services`), so KV's blobs are under
// `<cluster prefix>/v1/services/kv/` and R2's objects under
// `<cluster prefix>/v1/services/r2/<bucket>/`.
// A workerd node and a CellB node of one cluster each read what the other wrote, R2's multipart
// uploads included (S3's own, which workerd's S3 client makes).

const SCRIPT = "p11s";

function blobsProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "p11s-"));
  writeFileSync(
    join(dir, "index.js"),
    `const bytes = (n, seed) => {
      const b = new Uint8Array(n);
      for (let i = 0; i < n; i++) b[i] = (i * 7 + seed) % 251;
      return b;
    };
    const digest = async (b) =>
      [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))]
        .map((x) => x.toString(16).padStart(2, "0"))
        .join("");
    export default {
      async fetch(request, env) {
        try {
          return await route(request, env);
        } catch (e) {
          return new Response(String(e?.stack ?? e), { status: 500 });
        }
      },
    };
    async function route(request, env) {
        const url = new URL(request.url);
        const q = (k) => url.searchParams.get(k);
        const n = () => Number(q("n"));
        const seed = () => Number(q("seed") ?? 0);
        switch (url.pathname) {
          case "/kv/put":
            await env.KV.put(q("key"), bytes(n(), seed()), { metadata: { n: n() } });
            return Response.json({ ok: true });
          case "/kv/get": {
            const { value, metadata } = await env.KV.getWithMetadata(q("key"), "arrayBuffer");
            if (value === null) return Response.json(null);
            return Response.json({ size: value.byteLength, sha: await digest(value), metadata });
          }
          case "/r2/put": {
            const o = await env.R2.put(q("key"), bytes(n(), seed()), {
              httpMetadata: { contentType: "application/x-test" },
              customMetadata: { n: q("n"), city: "東京" },
            });
            return Response.json({ etag: o.etag, size: o.size });
          }
          case "/r2/get": {
            const o = await env.R2.get(q("key"));
            if (!o) return Response.json(null);
            const b = await o.arrayBuffer();
            return Response.json({
              size: o.size,
              sha: await digest(b),
              etag: o.etag,
              contentType: o.httpMetadata.contentType ?? null,
              custom: o.customMetadata,
            });
          }
          case "/r2/list":
            return Response.json((await env.R2.list()).objects.map((o) => o.key));
          case "/r2/begin": {
            const u = await env.R2.createMultipartUpload(q("key"), {
              httpMetadata: { contentType: "application/x-parts" },
              customMetadata: { by: q("by") },
            });
            return Response.json({ id: u.uploadId });
          }
          case "/r2/part": {
            const u = env.R2.resumeMultipartUpload(q("key"), q("id"));
            const p = await u.uploadPart(Number(q("part")), bytes(n(), seed()));
            return Response.json({ partNumber: p.partNumber, etag: p.etag });
          }
          case "/r2/complete": {
            const u = env.R2.resumeMultipartUpload(q("key"), q("id"));
            const o = await u.complete(JSON.parse(q("parts")));
            return Response.json({ etag: o.etag, size: o.size });
          }
        }
        return new Response("not found", { status: 404 });
    }`,
  );
  writeFileSync(
    join(dir, "wrangler.json"),
    JSON.stringify({
      name: SCRIPT,
      main: "index.js",
      compatibility_date: "2026-10-01",
      kv_namespaces: [{ binding: "KV", id: "kv-1" }],
      r2_buckets: [{ binding: "R2", bucket_name: "photos" }],
    }),
  );
  return dir;
}

/** What the Worker's `bytes(n, seed)` is, by its SHA-256. */
async function sha(n: number, seed = 0): Promise<string> {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 7 + seed) % 251;
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b)), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");
}

/** The cluster's bucket, as the nodes see it (their prefix). */
const clusterBucket = (prefix: string) =>
  s3ObjectStore({ endpoint: ENDPOINT, bucket: BUCKET, prefix, region: "us-east-1", ...KEYS });

/** Retries until routed: workerd learns of a node at its next listing of node records. */
async function eventually<T>(f: () => Promise<T>, seconds = 30): Promise<T> {
  let last: unknown;
  for (let i = 0; i < seconds; i++) {
    try {
      return await f();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
  throw last;
}

describe.skipIf(!enabled)("P11s KV's and R2's blobs in a workerd cluster's bucket", () => {
  it("a workerd node and a CellB node read each other's KV values over 64 KiB", async () => {
    // One after the other: the namespace's object moves between them (each takes it over from
    // the bucket). Live, each reaches the other's KV objects (below).
    const dir = blobsProject();
    const prefix = `p11s-kv-${Math.random().toString(36).slice(2, 8)}`;
    const key = clusterKey();
    const json = async (node: { get(p: string): Promise<string> }, path: string) =>
      JSON.parse(await eventually(() => node.get(path)));
    const FROM_W = { size: 100_000, sha: await sha(100_000, 1), metadata: { n: 100_000 } };
    const FROM_C = { size: 200_000, sha: await sha(200_000, 2), metadata: { n: 200_000 } };
    const w = await workerd(dir, prefix, key);
    try {
      await json(w, "/kv/put?key=from-workerd&n=100000&seed=1");
    } finally {
      await w.stop();
    }
    const c = await cellb(dir, prefix, 20_000, 30_000, key, { scriptName: SCRIPT });
    try {
      expect(await json(c, "/kv/get?key=from-workerd")).toEqual(FROM_W);
      await json(c, "/kv/put?key=from-cellb&n=200000&seed=2");
    } finally {
      await c.stop();
    }
    const w2 = await workerd(dir, prefix, key);
    try {
      expect(await json(w2, "/kv/get?key=from-cellb")).toEqual(FROM_C);
      expect(await json(w2, "/kv/get?key=from-workerd")).toEqual(FROM_W);
    } finally {
      await w2.stop();
    }
    // Both values are blobs of the namespace's object, where workerd's KV keeps them in a
    // cluster: `v1/services/kv/<object id>/b/<random>`, the bytes as they are.
    const store = clusterBucket(prefix);
    const blobs = await store.list("v1/services/kv/");
    expect(blobs).toHaveLength(2);
    for (const k of blobs) expect(k).toMatch(/^v1\/services\/kv\/[0-9a-f]{64}\/b\/[0-9a-f]{64}$/);
    expect(new Set(blobs.map((k) => k.split("/")[3])).size).toBe(1);
    const sizes = await Promise.all(blobs.map(async (k) => (await store.get(k))?.body.length));
    expect(sizes.sort()).toEqual([100_000, 200_000]);
  }, 300_000);

  it("a workerd node and a CellB node read each other's R2 objects, kept as workerd keeps them", async () => {
    const dir = blobsProject();
    const prefix = `p11s-r2-${Math.random().toString(36).slice(2, 8)}`;
    const key = clusterKey();
    const w = await workerd(dir, prefix, key);
    const c = await cellb(dir, prefix, 20_000, 30_000, key, { scriptName: SCRIPT });
    try {
      const json = async (node: { get(p: string): Promise<string> }, path: string) =>
        JSON.parse(await eventually(() => node.get(path)));
      const fromW = await json(w, "/r2/put?key=from-workerd&n=300000&seed=3");
      const fromC = await json(c, "/r2/put?key=from-cellb&n=400000&seed=4");
      // Each R2 object is an object of the cluster's bucket, at `v1/services/r2/<bucket>/<key>`.
      const store = clusterBucket(prefix);
      expect(await store.list("v1/services/r2/")).toEqual([
        "v1/services/r2/photos/from-cellb",
        "v1/services/r2/photos/from-workerd",
      ]);
      // The same headers and the same R2 record (`x-amz-meta-workerd-r2`), but the upload time.
      const stored = async (k: string) => {
        const o = await store.get(`v1/services/r2/photos/${k}`);
        const { metadata, ...headers } = o?.attrs ?? {};
        const record = JSON.parse(metadata?.["workerd-r2"] ?? "null");
        expect(typeof record?.uploaded).toBe("number");
        delete record.uploaded;
        delete record.custom.n;
        return { headers, metadata: Object.keys(metadata ?? {}), record, size: o?.body.length };
      };
      expect({ ...(await stored("from-cellb")), size: 0 }).toEqual({
        ...(await stored("from-workerd")),
        size: 0,
      });
      for (const node of [w, c]) {
        expect(await json(node, "/r2/get?key=from-workerd")).toEqual({
          size: 300_000,
          sha: await sha(300_000, 3),
          etag: fromW.etag,
          contentType: "application/x-test",
          custom: { n: "300000", city: "東京" },
        });
        expect(await json(node, "/r2/get?key=from-cellb")).toEqual({
          size: 400_000,
          sha: await sha(400_000, 4),
          etag: fromC.etag,
          contentType: "application/x-test",
          custom: { n: "400000", city: "東京" },
        });
        expect(await json(node, "/r2/list")).toEqual(["from-cellb", "from-workerd"]);
      }
    } finally {
      await c.stop();
      await w.stop();
    }
  }, 300_000);

  it("R2's multipart uploads and puts over 8 MiB are S3's, across a workerd and a CellB node", async () => {
    const dir = blobsProject();
    const prefix = `p11s-mp-${Math.random().toString(36).slice(2, 8)}`;
    const key = clusterKey();
    const w = await workerd(dir, prefix, key);
    const c = await cellb(dir, prefix, 20_000, 30_000, key, { scriptName: SCRIPT });
    try {
      const json = async (node: { get(p: string): Promise<string> }, path: string) =>
        JSON.parse(await eventually(() => node.get(path)));
      const MIB = 1024 * 1024;
      // Begun on one node, its parts from both, completed on the other.
      const { id } = await json(w, "/r2/begin?key=parts&by=workerd");
      const p1 = await json(c, `/r2/part?key=parts&id=${id}&part=1&n=${5 * MIB}&seed=5`);
      const p2 = await json(w, `/r2/part?key=parts&id=${id}&part=2&n=${MIB}&seed=6`);
      const done = await json(
        c,
        `/r2/complete?key=parts&id=${id}&parts=${encodeURIComponent(JSON.stringify([p1, p2]))}`,
      );
      expect(done.size).toBe(6 * MIB);
      expect(done.etag).toMatch(/^[0-9a-f]{32}-2$/);
      const { id: id2 } = await json(c, "/r2/begin?key=parts-2&by=cellb");
      const q1 = await json(w, `/r2/part?key=parts-2&id=${id2}&part=1&n=${5 * MIB}&seed=7`);
      const q2 = await json(c, `/r2/part?key=parts-2&id=${id2}&part=2&n=1000&seed=8`);
      await json(
        w,
        `/r2/complete?key=parts-2&id=${id2}&parts=${encodeURIComponent(JSON.stringify([q1, q2]))}`,
      );
      // A put over 8 MiB is a multipart upload of S3's on both: the same etag for the same bytes.
      const big = 9 * MIB;
      const wBig = await json(w, `/r2/put?key=big-w&n=${big}&seed=9`);
      const cBig = await json(c, `/r2/put?key=big-c&n=${big}&seed=9`);
      expect(wBig.etag).toMatch(/^[0-9a-f]{32}-2$/);
      expect(cBig.etag).toBe(wBig.etag);
      for (const node of [w, c]) {
        expect(await json(node, "/r2/get?key=parts")).toMatchObject({
          size: 6 * MIB,
          etag: done.etag,
          contentType: "application/x-parts",
          custom: { by: "workerd" },
        });
        expect(await json(node, "/r2/get?key=parts-2")).toMatchObject({
          size: 5 * MIB + 1000,
          contentType: "application/x-parts",
          custom: { by: "cellb" },
        });
        expect((await json(node, "/r2/get?key=big-c")).sha).toBe(await sha(big, 9));
      }
    } finally {
      await c.stop();
      await w.stop();
    }
  }, 300_000);
});

/**
 * A project with two KV namespaces, a D1 database and two queues of one shard each (their
 * consumers' `max_concurrency` is 1), whose consumer records each message it got in the database
 * (table `got`).
 */
function servicesProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "p11s-"));
  writeFileSync(
    join(dir, "index.js"),
    `export default {
      async fetch(request, env) {
        try {
          return await route(request, env);
        } catch (e) {
          return new Response(String(e?.stack ?? e), { status: 500 });
        }
      },
      async queue(batch, env) {
        for (const m of batch.messages) {
          await env.DB.prepare("INSERT INTO got VALUES (?)").bind(m.body).run();
          m.ack();
        }
      },
    };
    async function route(request, env) {
      const url = new URL(request.url);
      const q = (k) => url.searchParams.get(k);
      const kv = q("ns") === "2" ? env.KV2 : env.KV;
      switch (url.pathname) {
        case "/kv/put":
          await kv.put(q("key"), q("value"));
          return Response.json({ ok: true });
        case "/kv/get":
          return Response.json(await kv.get(q("key")));
        case "/sql":
          return Response.json((await env.DB.prepare(q("q")).all()).results);
        case "/send":
          await (q("q") === "2" ? env.Q2 : env.Q).send(q("m"));
          return Response.json({ ok: true });
      }
      return new Response("not found", { status: 404 });
    }`,
  );
  writeFileSync(
    join(dir, "wrangler.json"),
    JSON.stringify({
      name: SCRIPT,
      main: "index.js",
      compatibility_date: "2026-10-01",
      kv_namespaces: [
        { binding: "KV", id: "kv-1" },
        { binding: "KV2", id: "kv-2" },
      ],
      d1_databases: [{ binding: "DB", database_name: "db", database_id: "db-1" }],
      queues: {
        producers: [
          { binding: "Q", queue: "jobs" },
          { binding: "Q2", queue: "jobs2" },
        ],
        consumers: [
          { queue: "jobs", max_batch_timeout: 0, max_concurrency: 1 },
          { queue: "jobs2", max_batch_timeout: 0, max_concurrency: 1 },
        ],
      },
    }),
  );
  return dir;
}

// The objects of a project's bundled services, between a workerd node and a CellB node of one
// cluster at once: workerd names them as classes of the services' own Workers (cli/project.rs:
// `KVNamespace` of `<script>-kv`, `QueueShard` of `<script>-queues`, `D1Database` of
// `<script>-d1`), and so does CellB, so each node's calls reach the objects the other leads
// (statewalker/cellb.dev#538). Before, CellB named them by its own storage name
// (`workerd-state:kv:KVNamespace` of `<script>`): workerd refused them (`no clustered Durable
// Object class "workerd-state:kv:KVNamespace" in "p11s"`), and CellB refused workerd's.
describe.skipIf(!enabled)("P11s a project's KV, queue and D1 objects across the runtimes", () => {
  it("a KV read, a queue send and a D1 query are answered by the other runtime's node", async () => {
    const dir = servicesProject();
    const prefix = `p11s-svc-${Math.random().toString(36).slice(2, 8)}`;
    const key = clusterKey();
    const w = await workerd(dir, prefix, key);
    const c = await cellb(dir, prefix, 20_000, 30_000, key, { scriptName: SCRIPT });
    try {
      const json = async (node: { get(p: string): Promise<string> }, path: string) =>
        JSON.parse(await eventually(() => node.get(path)));
      const sql = (s: string) => `/sql?q=${encodeURIComponent(s)}`;
      // Each node first touches one of each, which it then leads: workerd kv-1, the database
      // and the shard of `jobs`; CellB kv-2 and the shard of `jobs2`.
      await json(w, "/kv/put?key=w&value=from-workerd");
      await json(c, "/kv/put?ns=2&key=c&value=from-cellb");
      await json(w, sql("CREATE TABLE got (x)"));
      await json(w, "/send?m=w1");
      await json(c, "/send?q=2&m=c2");
      // workerd's kv-1, read by CellB; CellB's kv-2, read by workerd.
      expect(await json(c, "/kv/get?key=w")).toBe("from-workerd");
      expect(await json(w, "/kv/get?ns=2&key=c")).toBe("from-cellb");
      // Each queue's shard, sent to by the node that does not lead it. Each shard delivers to
      // its own node's consumer, which records the message in the database workerd leads.
      await json(c, "/send?m=c1");
      await json(w, "/send?q=2&m=w2");
      const got = await eventually(async () => {
        const rows = (await json(c, sql("SELECT x FROM got ORDER BY x"))) as { x: string }[];
        if (rows.length < 4) throw new Error(`got ${JSON.stringify(rows)}`);
        return rows;
      }, 60);
      expect(got).toEqual([{ x: "c1" }, { x: "c2" }, { x: "w1" }, { x: "w2" }]);
      // The database read through either node.
      expect(await json(w, sql("SELECT count(*) AS n FROM got"))).toEqual([{ n: 4 }]);
    } finally {
      await c.stop();
      await w.stop();
    }
  }, 300_000);
});
