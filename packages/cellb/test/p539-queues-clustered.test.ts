import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { memoryObjectStore, type ObjectStore } from "../src/index.js";
import { startFleetNode } from "../src/node.js";

// Queues on a bucket, as a workerd cluster runs them (workerd v1.20261217.1, cli/project.rs
// `queues_services` when `joining` a cluster): the Queues Worker gets `CLUSTERED`, so queues.js
// takes the process id as each instance's id and a random shard seed per isolate. Each node's
// producers then send to shards of their own, placed on that node by the first send, which
// deliver to that node's consumer; a shard answering from another node moves the pick on. A node
// that is gone leaves its shards to the others: their alarms fire there, and they deliver what
// it left. statewalker/cellb.dev#539.

const KEY = "k".repeat(64);
const temps: string[] = [];
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** A project sending to queue `jobs` (`/send?m=&delay=`) and listing what its consumer got. */
function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "p539-"));
  temps.push(dir);
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "p539",
      main: "index.js",
      compatibility_date: "2026-01-01",
      queues: {
        producers: [{ binding: "Q", queue: "jobs" }],
        consumers: [{ queue: "jobs", max_batch_timeout: 0 }],
      },
    }),
  );
  writeFileSync(
    join(dir, "index.js"),
    `const got = [];
    export default {
      async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname === "/send") {
          const delay = Number(url.searchParams.get("delay") ?? 0);
          await env.Q.send(url.searchParams.get("m"), delay ? { delaySeconds: delay } : {});
          return new Response("sent");
        }
        return Response.json(got);
      },
      async queue(batch) {
        for (const m of batch.messages) {
          got.push(m.body);
          m.ack();
        }
      },
    };`,
  );
  return dir;
}

const node = (dir: string, store: ObjectStore, format: "celld" | "workerd") =>
  startFleetNode({
    dir,
    store,
    listen: "127.0.0.1:0",
    format,
    ...(format === "workerd" ? { clusterKey: KEY } : {}),
  });

const ok = async (url: string) => {
  const res = await fetch(url);
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text}`);
  return text;
};

/** What each node's consumer got, once they got `n` messages together (or after 20 s). */
async function consumed(urls: string[], n: number): Promise<string[][]> {
  let got: string[][] = [];
  for (let i = 0; i < 400; i++) {
    got = await Promise.all(urls.map(async (u) => JSON.parse(await ok(`${u}/got`)) as string[]));
    if (got.flat().length >= n) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  return got;
}

describe("P539 Queues on a bucket are clustered, as in a workerd cluster", () => {
  for (const format of ["celld", "workerd"] as const)
    it(`a ${format === "celld" ? "celld fleet" : "workerd cluster"}: each node's producer sends to a shard of its own, which delivers to that node's consumer`, async () => {
      vi.stubEnv("CELLB_STORAGE_FORMAT", "");
      const dir = project();
      const store = memoryObjectStore();
      const a = await node(dir, store, format);
      const b = await node(dir, store, format);
      try {
        await ok(`${a.url}/send?m=a1`);
        // Should both nodes' seeds pick one shard (1 in 1024), A's first send placed it on A:
        // B's first send is answered from A, which moves B's pick on, to a shard of B's own.
        await ok(`${b.url}/send?m=b1`);
        await ok(`${b.url}/send?m=b2`);
        const [onA, onB] = await consumed([a.url, b.url], 3);
        expect([...onA, ...onB].sort()).toEqual(["a1", "b1", "b2"]);
        expect(onA).toContain("a1");
        expect(onB).toContain("b2");
      } finally {
        await Promise.all([a.close(), b.close()]);
      }
    }, 60_000);

  for (const format of ["celld", "workerd"] as const)
    it(`a ${format === "celld" ? "celld fleet" : "workerd cluster"}: the shards of a node that is gone are taken over, their alarms firing on another node`, async () => {
      vi.stubEnv("CELLB_STORAGE_FORMAT", "");
      const dir = project();
      const store = memoryObjectStore();
      const a = await node(dir, store, format);
      try {
        // Due in 2 s: A's shard holds it, its alarm set for then, when A is gone.
        await ok(`${a.url}/send?m=late&delay=2`);
        expect(JSON.parse(await ok(`${a.url}/got`))).toEqual([]);
      } finally {
        await a.close();
      }
      const c = await node(dir, store, format);
      try {
        const [onC] = await consumed([c.url], 1);
        expect(onC).toEqual(["late"]);
      } finally {
        await c.close();
      }
    }, 60_000);
});
