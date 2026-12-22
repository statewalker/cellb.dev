import { describe, expect, it } from "vitest";
import { bindCaches, createCacheBinding, workerCaches } from "../src/bindings/cache.js";
import { ClusteredCacheStore } from "../src/bindings/cache-cluster.js";
import { leaseWaitMs } from "../src/bindings/cache-cluster-logic.js";
import { CacheDirectory } from "../src/bindings/cache-directory.js";
import { successor } from "../src/bucket/workerd-handoff.js";
import { sharedServicesHandler, sharedServicesOver } from "../src/project/shared-services.js";

// The clustered cache's store on each node (bindings/cache-cluster.ts), a port of workerd
// 1.20261217.1's server/services/cache-cluster.rs, over a transport in memory: each message is
// the HTTP request workerd sends to the peer's cache service (`GET`/`PUT`/`POST
// http://cache/<key>`, `cf-cache-op`, `cf-cache-have`), answered `cf-cache-reply: value <node>
// <count>`, `same`, `miss`, `applied <had>`, `not-home` or `inactive`. statewalker/cellb.dev#564.

const TIMING = { staleMs: 1_500, joinMs: 0, timeoutMs: 1_500, leaseMs: 300 };
const enc = new TextEncoder();
const dec = new TextDecoder();

/** A record as an entry's file holds it, fresh for `ms`. */
const record = (body: string, ms = 3_600_000) =>
  enc.encode(`${Date.now() + ms}\r\nHTTP/1.1 200 OK\r\ncache-control: max-age=3600\r\n\r\n${body}`);
const bodyOf = async (
  f: { size: number; read(s: number, n: number): AsyncIterable<Uint8Array> } | undefined,
) => {
  if (!f) return undefined;
  let out = "";
  for await (const c of f.read(0, f.size)) out += dec.decode(c, { stream: true });
  return out.slice(out.indexOf("\r\n\r\n") + 4);
};
const once = async function* (b: Uint8Array) {
  yield b;
};

/** Nodes `names`, their messages delivered in memory; `down` nodes cannot be reached. */
function cluster(names: string[]) {
  const stores = new Map<string, ClusteredCacheStore>();
  const down = new Set<string>();
  const draining = new Set<string>();
  const sent: {
    from: string;
    to: string;
    method: string;
    url: string;
    headers: [string, string][];
    reply?: string;
  }[] = [];
  for (const node of names)
    stores.set(
      node,
      new ClusteredCacheStore({
        node,
        name: "app-cache",
        timing: TIMING,
        // Fresh, registered long ago, its lease holding.
        membership: () => ({
          listing: [Date.now(), names.filter((n) => !gone.has(n))],
          registered: Date.now() - 60_000,
          leaseUntil: Date.now() + 60_000,
          draining: draining.has(node),
        }),
        send: async (to, request) => {
          const m = {
            from: node,
            to,
            method: request.method,
            url: request.url,
            headers: [...request.headers] as [string, string][],
            reply: undefined as string | undefined,
          };
          sent.push(m);
          if (down.has(to)) throw new Error(`cluster node ${to} is not live`);
          const answer = await (stores.get(to) as ClusteredCacheStore).message(node, request);
          m.reply = answer.headers.get("cf-cache-reply") ?? undefined;
          return answer;
        },
      }),
    );
  const gone = new Set<string>();
  const of = (n: string) => stores.get(n) as ClusteredCacheStore;
  return {
    of,
    down,
    draining,
    gone,
    sent,
    home: (key: string) =>
      successor(
        key,
        names.filter((n) => !gone.has(n)),
      ) as string,
    put: async (n: string, key: string, body: string, ms?: number) =>
      of(n).put(key, await of(n).draft(key, once(record(body, ms)))),
    get: async (n: string, key: string) => bodyOf(await of(n).get(key)),
    close: () => {
      for (const s of stores.values()) s.close();
    },
  };
}

const KEY = "default/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("P564: the clustered cache's store on each node", () => {
  it("a put through any node is stored at the key's home, and read through every node", async () => {
    const c = cluster(["node-a", "node-b", "node-c"]);
    try {
      const home = c.home(KEY);
      const other = ["node-a", "node-b", "node-c"].find((n) => n !== home) as string;
      expect(await c.put(other, KEY, "one")).toBe(true);
      for (const n of ["node-a", "node-b", "node-c"]) expect(await c.get(n, KEY)).toBe("one");
      // The messages, as workerd sends them: a put to the home, matches from the others.
      const put = c.sent.find((m) => m.method === "PUT");
      expect(put).toMatchObject({
        from: other,
        to: home,
        url: `http://cache/${KEY}`,
        reply: "applied false",
      });
      expect(put?.headers.map(([k]) => k)).toEqual(["cf-cache-op"]);
      const got = c.sent.filter((m) => m.method === "GET");
      expect(got.map((m) => m.reply)).toEqual([`value ${home} 1`, `value ${home} 1`]);
      // A write replaces the value and its near copies everywhere before it is done.
      expect(await c.put(home, KEY, "two")).toBe(true);
      for (const n of ["node-a", "node-b", "node-c"]) expect(await c.get(n, KEY)).toBe("two");
      expect(await c.of(other).delete(KEY, 0n)).toBe(true);
      for (const n of ["node-a", "node-b", "node-c"]) expect(await c.get(n, KEY)).toBe(undefined);
      expect(await c.of(home).delete(KEY, 0n)).toBe(false);
      expect(c.sent.find((m) => m.method === "POST")?.reply).toBe("applied true");
    } finally {
      c.close();
    }
  });

  it("a near copy is served within its lease, then renewed by its version", async () => {
    const c = cluster(["node-a", "node-b"]);
    try {
      const home = c.home(KEY);
      const other = home === "node-a" ? "node-b" : "node-a";
      await c.put(home, KEY, "v");
      expect(await c.get(other, KEY)).toBe("v");
      const asked = () => c.sent.filter((m) => m.method === "GET").length;
      expect(asked()).toBe(1);
      expect(await c.get(other, KEY)).toBe("v");
      expect(asked()).toBe(1);
      await sleep(TIMING.leaseMs + 50);
      expect(await c.get(other, KEY)).toBe("v");
      const [first, renewal] = c.sent.filter((m) => m.method === "GET");
      const version = (first.reply as string).replace(/^value /, "");
      expect(version).toMatch(new RegExp(`^${home} [0-9]+$`));
      expect(renewal.headers).toContainEqual(["cf-cache-have", version]);
      expect(renewal.reply).toBe("same");
    } finally {
      c.close();
    }
  });

  it("a write is acknowledged only once the leases on the old value ran out", async () => {
    const c = cluster(["node-a", "node-b"]);
    try {
      const home = c.home(KEY);
      const other = home === "node-a" ? "node-b" : "node-a";
      await c.put(home, KEY, "old");
      expect(await c.get(other, KEY)).toBe("old");
      const t = Date.now();
      expect(await c.put(home, KEY, "new")).toBe(true);
      expect(Date.now() - t).toBeGreaterThanOrEqual(leaseWaitMs(TIMING) - 60);
      expect(await c.get(other, KEY)).toBe("new");
    } finally {
      c.close();
    }
  });

  it("a home out of reach: a match misses, a put's outcome is unknown, a delete fails", async () => {
    const c = cluster(["node-a", "node-b"]);
    try {
      const home = c.home(KEY);
      const other = home === "node-a" ? "node-b" : "node-a";
      await c.put(home, KEY, "v");
      c.down.add(home);
      expect(await c.get(other, KEY)).toBe(undefined);
      expect(await c.put(other, KEY, "w")).toBe(undefined);
      // A delete waits for its target to leave the view, then times out: as workerd's, which
      // `cache.delete()` rejects ("Unable to delete cached response.").
      const dir = new CacheDirectory(undefined, { store: c.of(other) });
      expect(await dir.purge(KEY)).toBe(undefined);
      // Once the home has left the view, the delete goes on down the ranking.
      c.gone.add(home);
      expect(await c.of(other).delete(KEY, 0n)).toBe(false);
    } finally {
      c.close();
    }
  }, 10_000);

  it("a draining node serves none of its keys and stores no put, the others serve theirs", async () => {
    const c = cluster(["node-a", "node-b"]);
    try {
      const home = c.home(KEY);
      const other = home === "node-a" ? "node-b" : "node-a";
      await c.put(other, KEY, "v");
      c.draining.add(home);
      c.of(home).drain();
      expect(await c.get(other, KEY)).toBe(undefined);
      expect(await c.put(other, KEY, "w")).toBe(false);
      expect(c.sent.at(-1)?.reply).toBe("inactive");
      // A delete the home refuses as inactive goes on down the ranking: the next node, active,
      // answers that the key is not its own, which proves no node holds it.
      expect(await c.of(other).delete(KEY, 0n)).toBe(false);
      expect(c.sent.at(-1)).toMatchObject({ method: "POST", to: home, reply: "inactive" });
    } finally {
      c.close();
    }
  });

  it("an entry that expired is a miss, and its home drops it", async () => {
    const c = cluster(["node-a", "node-b"]);
    try {
      const home = c.home(KEY);
      const other = home === "node-a" ? "node-b" : "node-a";
      expect(await c.put(other, KEY, "brief", 100)).toBe(true);
      await sleep(150);
      expect(await c.get(other, KEY)).toBe(undefined);
      expect(c.sent.at(-1)?.reply).toBe("miss");
      expect(await c.of(home).delete(KEY, 0n)).toBe(false);
      // Through the cache service: a stale near copy is a miss, dropped where it was read.
      const dir = new CacheDirectory(undefined, { store: c.of(other) });
      expect(await c.put(home, KEY, "short", 1_000)).toBe(true);
      expect(await c.get(other, KEY)).toBe("short");
      await sleep(1_100);
      expect(await dir.get(KEY)).toBe(undefined);
    } finally {
      c.close();
    }
  });

  it("a delete whose outcome is unknown rejects, as workerd's; a put's is ignored", async () => {
    // workerd's cache service answers such a PURGE 500, and api/cache.c++ throws; a put's 500
    // the Cache API ignores.
    const binding = createCacheBinding();
    bindCaches(binding, {
      get: async () => undefined,
      put: async (_key, payload) => {
        for await (const _ of payload);
        return 500;
      },
      purge: async () => undefined,
    });
    const caches = workerCaches(binding, Response) as {
      default: {
        put(r: string, v: Response): Promise<undefined>;
        delete(r: string): Promise<boolean>;
      };
    };
    const value = new Response("v", { headers: { "cache-control": "max-age=60" } });
    await expect(caches.default.put("https://x.example/", value)).resolves.toBeUndefined();
    await expect(caches.default.delete("https://x.example/")).rejects.toThrow(
      /^Unable to delete cached response\.$/,
    );
  });

  it("an outcome that is unknown crosses the link between threads as one", async () => {
    let fail = false;
    const link = sharedServicesOver(
      sharedServicesHandler({
        cache: {
          get: async () => undefined,
          put: async (_key, payload) => {
            for await (const _ of payload);
            if (fail) throw new Error("the keeper failed");
            return 500;
          },
          purge: async () => {
            if (fail) throw new Error("the keeper failed");
            return undefined;
          },
        },
      }),
    ).cache;
    const entry = KEY;
    expect(await link.put(entry, once(record("v")))).toBe(500);
    expect(await link.purge(entry)).toBe(undefined);
    // A failure of the keeper is not an outcome: it fails the call.
    fail = true;
    await expect(link.put(entry, once(record("v")))).rejects.toThrow("the keeper failed");
    await expect(link.purge(entry)).rejects.toThrow("the keeper failed");
  });

  it("refuses a malformed message", async () => {
    const c = cluster(["node-a"]);
    try {
      await expect(
        c.of("node-a").message("node-b", new Request(`http://cache/${KEY}`)),
      ).rejects.toThrow("a malformed message from node-b");
      await expect(
        c
          .of("node-a")
          .message(
            "node-b",
            new Request(`http://elsewhere/${KEY}`, { headers: { "cf-cache-op": "1" } }),
          ),
      ).rejects.toThrow("malformed");
      await expect(
        c.of("node-a").message(
          "node-b",
          new Request(`http://cache/${KEY}`, {
            headers: { "cf-cache-op": "1", "cf-cache-have": "x" },
          }),
        ),
      ).rejects.toThrow("malformed");
    } finally {
      c.close();
    }
  });
});
