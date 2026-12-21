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
    // the bucket). A CellB node does not reach a workerd node's KV objects live: it names them by
    // its own class, which workerd's cluster port does not know.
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
});
