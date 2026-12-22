import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { s3ObjectStore } from "../src/index.js";
import { startFleetNode } from "../src/node.js";
import { BUCKET, clusterKey, ENDPOINT, enabled, KEYS, workerd } from "./workerd-interop.js";

// The Cache API across a workerd node and a CellB node of one cluster, as workerd v1.20261217.1
// runs it in a cluster (server/services/cache-cluster.rs over cluster/logic/cache.rs): one cache,
// `<script>-cache`, each key held by the node rendezvous hashing ranks first among the live
// nodes, near copies leased to the others, its messages HTTP to the other node's cache service
// over the cluster port (`getEntrypoint`, then `startEvent` naming the sender as `forwardedBy`).
// Both runtimes run workerd's default times: a node serves its keys 25 s after it registered.
// statewalker/cellb.dev#564.

const SCRIPT = "p11t";

function cacheProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "p11t-"));
  writeFileSync(
    join(dir, "index.js"),
    `export default {
      async fetch(request) {
        const url = new URL(request.url);
        const key = new Request("https://cache.example/" + url.searchParams.get("k"));
        if (url.pathname === "/put") {
          await caches.default.put(key, new Response(url.searchParams.get("v"), {
            headers: { "cache-control": "max-age=3600" },
          }));
          return new Response("put");
        }
        if (url.pathname === "/del") return new Response(String(await caches.default.delete(key)));
        const hit = await caches.default.match(key);
        return new Response(hit ? "hit " + (await hit.text()) : "miss");
      },
    };`,
  );
  writeFileSync(
    join(dir, "wrangler.json"),
    JSON.stringify({ name: SCRIPT, main: "index.js", compatibility_date: "2026-10-01" }),
  );
  return dir;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!enabled)("P11t one Cache API cache across a workerd node and a CellB node", () => {
  it("what either runtime stores, replaces and deletes, the other sees", async () => {
    const dir = cacheProject();
    const prefix = `p11t-${Math.random().toString(36).slice(2, 8)}`;
    const key = clusterKey();
    const w = await workerd(dir, prefix, key);
    const c = await startFleetNode({
      dir,
      store: s3ObjectStore({
        endpoint: ENDPOINT,
        bucket: BUCKET,
        prefix,
        region: "us-east-1",
        ...KEYS,
      }),
      listen: "127.0.0.1:0",
      format: "workerd",
      clusterKey: key,
    });
    const cget = async (path: string) => {
      const r = await fetch(c.url + path);
      const text = await r.text();
      if (!r.ok) throw new Error(`cellb ${path}: ${r.status} ${text}`);
      return text;
    };
    try {
      // Until both serve (a join of 25 s, a listing every 3 s): what workerd stores, CellB finds.
      const deadline = Date.now() + 90_000;
      for (;;) {
        await w.get("/put?k=probe&v=1");
        if ((await cget("/get?k=probe")) === "hit 1") break;
        if (Date.now() > deadline) throw new Error(`no shared cache:\n${w.log().slice(-2000)}`);
        await sleep(1_000);
      }
      // Sixteen keys, held some by one node and some by the other.
      const keys = Array.from({ length: 16 }, (_, i) => `k${i}`);
      for (const k of keys) await w.get(`/put?k=${k}&v=${k}-w`);
      for (const k of keys) {
        expect(await cget(`/get?k=${k}`)).toBe(`hit ${k}-w`);
        expect(await w.get(`/get?k=${k}`)).toBe(`hit ${k}-w`);
      }
      // CellB replaces each value: workerd sees the new one, its near copies too.
      for (const k of keys) await cget(`/put?k=${k}&v=${k}-c`);
      for (const k of keys) {
        expect(await w.get(`/get?k=${k}`)).toBe(`hit ${k}-c`);
        expect(await cget(`/get?k=${k}`)).toBe(`hit ${k}-c`);
      }
      // And workerd's writes replace CellB's near copies.
      for (const k of keys) await w.get(`/put?k=${k}&v=${k}-w2`);
      for (const k of keys) expect(await cget(`/get?k=${k}`)).toBe(`hit ${k}-w2`);
      // A delete through either is a miss on both, and says whether the value was there.
      for (const [i, k] of keys.entries())
        expect(i % 2 ? await cget(`/del?k=${k}`) : await w.get(`/del?k=${k}`)).toBe("true");
      for (const k of keys) {
        expect(await w.get(`/get?k=${k}`)).toBe("miss");
        expect(await cget(`/get?k=${k}`)).toBe("miss");
      }
      expect(await w.get("/del?k=k1")).toBe("false");
      expect(await cget("/del?k=k0")).toBe("false");
    } finally {
      await c.close();
      await w.stop();
    }
  }, 300_000);
});
