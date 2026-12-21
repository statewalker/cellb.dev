import type { ChildProcess } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import {
  celldBucket,
  createCellRuntime,
  DurableObject,
  memoryObjectStore,
  type ObjectStore,
  runInDurableObject,
} from "../src/index.js";
import { loadNodeProject, nodeSqliteOpener, sqliteObjectStore } from "../src/node.js";
import { startCelldDev } from "../test/celld-dev.js";
import { textWithLog } from "./uncaught.js";

// Hand-over while BOTH runtimes are up (celld dev and cellb on one bucket): each refuses
// a cell whose owner is live, the cell moves only when its owner stops or loses its lease, and a
// node that cannot renew its lease stops acknowledging before the other may take over.
const CELLD = process.env.CELLD_BIN;
const counter = join(__dirname, "../conformance/celld-examples/counter");

// `until`: the log line to wait for. A node that never becomes ready (it refuses a cell) exits
// at its own 30 s readiness deadline: wait for it to listen instead.
const celldDev = (dir: string, until: "ready" | "listening" = "ready") =>
  startCelldDev(dir, { until });
const stop = (p: ChildProcess) =>
  new Promise<void>((r) => {
    if (p.exitCode !== null || p.signalCode !== null) return r();
    p.once("exit", () => r());
    p.kill("SIGTERM");
  });
const inc = async (f: (u: string) => Promise<Response>) => {
  // cellb's refusals reach the client as a bare 500: textWithLog adds the logged error
  const text = await textWithLog(() => f("/increment?name=a"));
  try {
    return { n: JSON.parse(text).n as number };
  } catch {
    return { refused: text };
  }
};
async function cellb(dir: string, store: ObjectStore, node: string) {
  const bucket = celldBucket(store, { node, leaseTtlMs: 3_000 });
  const { runtime } = await loadNodeProject(dir, {
    openSql: nodeSqliteOpener(),
    files: new MemFilesApi(),
    storage: bucket,
  });
  return {
    inc: () => inc((u) => runtime.fetch(new Request(`http://w${u}`))),
    close: () => runtime.close(),
  };
}
const until = async <T>(f: () => Promise<T>, ok: (v: T) => boolean, ms: number) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 300));
  }
};

// The celld tests run at once: each has its own project dir (bucket), node name and ports.
describe.skipIf(!CELLD)("P11i live hand-over between celld and cellb", { concurrent: true }, () => {
  it("each refuses a live owner's cell; the cell moves when its owner stops; celld reads our node record", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "live-")), "counter");
    cpSync(counter, dir, { recursive: true });
    const c1 = await celldDev(dir);
    expect(await inc((u) => fetch(c1.base + u))).toEqual({ n: 1 });
    const store = sqliteObjectStore(join(dir, ".celld/dev/objects.sqlite3"));
    const w = await cellb(dir, store, "cellb-live");
    expect(await w.inc()).toEqual({ refused: expect.stringContaining("owned by another") }); // celld is live
    expect(await inc((u) => fetch(c1.base + u))).toEqual({ n: 2 }); // celld keeps serving
    await stop(c1.p);
    // celld's node lease expires (~10 s), then cellb takes the cell over.
    expect(
      await until(
        () => w.inc(),
        (r) => "n" in r,
        20_000,
      ),
    ).toEqual({ n: 3 });
    // cellb owns the cell, so this celld refuses it and never logs "ready": waiting for that would
    // run into its own 30 s readiness deadline, where it exits and the next request is refused.
    const c2 = await celldDev(dir, "listening");
    try {
      const refused = await inc((u) => fetch(c2.base + u)); // cellb is live: celld refuses
      expect(refused, JSON.stringify(refused)).toEqual({
        refused: expect.stringContaining("owner is currently unreachable"),
      });
      expect(await w.inc()).toEqual({ n: 4 });
      await w.close(); // releases the lease record: celld may take over at once
      expect(
        await until(
          () => inc((u) => fetch(c2.base + u)),
          (r) => "n" in r,
          15_000,
        ),
      ).toEqual({ n: 5 });
      // our node record decodes in celld (a malformed one breaks its fleet posture repair)
      expect(c2.log()).not.toMatch(/posture repair failed error=decode/);
    } finally {
      await stop(c2.p);
    }
  }, 120_000);

  it("a cellb node cut off from the bucket fences itself; celld takes the cell over, no split brain", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "partition-")), "counter");
    cpSync(counter, dir, { recursive: true });
    const c0 = await celldDev(dir);
    await stop(c0.p); // the bucket exists; celld's own lease will expire
    const real = sqliteObjectStore(join(dir, ".celld/dev/objects.sqlite3"));
    let partitioned = false;
    const store: ObjectStore = {
      get: (k) => (partitioned ? Promise.reject(new Error("partition")) : real.get(k)),
      put: (k, b, c, a) =>
        partitioned ? Promise.reject(new Error("partition")) : real.put(k, b, c, a),
      list: (p) => (partitioned ? Promise.reject(new Error("partition")) : real.list(p)),
      delete: (k) => (partitioned ? Promise.reject(new Error("partition")) : real.delete(k)),
    };
    const w = await cellb(dir, store, "cellb-cut");
    expect(
      await until(
        () => w.inc(),
        (r) => "n" in r,
        20_000,
      ),
    ).toEqual({ n: 1 });
    partitioned = true;
    // Within the lease TTL (3 s) every cell stops: nothing more is acknowledged.
    await new Promise((r) => setTimeout(r, 3_500));
    expect(await w.inc()).toEqual({ refused: expect.any(String) });
    const c1 = await celldDev(dir);
    try {
      expect(
        await until(
          () => inc((u) => fetch(c1.base + u)),
          (r) => "n" in r,
          15_000,
        ),
      ).toEqual({ n: 2 });
      partitioned = false; // the partition heals: the old owner still refuses (celld owns it)
      expect(await w.inc()).toEqual({ refused: expect.any(String) });
      expect(await inc((u) => fetch(c1.base + u))).toEqual({ n: 3 });
    } finally {
      await w.close().catch(() => {});
      await stop(c1.p);
      real.close();
    }
  }, 120_000);
});

// Not concurrent with the hand-over tests above: it runs a cellb runtime and celld on one SQLite
// bucket, and while celld tries to claim the cell, the runtime's synchronous SQLite calls wait on
// celld's writes and hold up this worker's event loop, where the tests above keep 3 s leases.
describe.skipIf(!CELLD)("P11i celld 0.6.3: a lost ownership record", () => {
  it("both refuse a cell whose own.json is gone while its LTX remains; the released-record repair restores it", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "lost-")), "counter");
    cpSync(counter, dir, { recursive: true });
    const c1 = await celldDev(dir);
    expect(await inc((u) => fetch(c1.base + u))).toEqual({ n: 1 });
    expect(await inc((u) => fetch(c1.base + u))).toEqual({ n: 2 });
    await stop(c1.p);
    const store = sqliteObjectStore(join(dir, ".celld/dev/objects.sqlite3"));
    const own = (await store.list("cells/Counter:")).find((k) => k.endsWith("/own.json"))!;
    const scope = own.split("/")[1];
    await store.delete(own); // e.g. a bucket lifecycle rule
    rmSync(join(dir, ".celld/dev/runtime"), { recursive: true, force: true });
    // cellb refuses, as celld 0.6.3 does …
    const w = await cellb(dir, store, "cellb-lost");
    try {
      expect(await w.inc()).toEqual({ refused: expect.stringContaining("ownership record lost") });
      // … and celld itself: `celld dev` reports the lost record (and, the cell refused, does
      // not become ready)
      // Asked while it listens, well before its readiness deadline (30 s), when it exits: a
      // request after that reaches no cell, and nothing logs the lost record.
      const c2 = await celldDev(dir, "listening");
      const ask = () =>
        inc((u) =>
          fetch(c2.base + u, { signal: AbortSignal.timeout(8_000) }).catch(
            (e) => new Response(String(e)),
          ),
        );
      expect(await ask()).toEqual({ refused: expect.any(String) });
      for (let i = 0; i < 100 && !/celld ownership record lost/.test(c2.log()); i++) {
        await new Promise((r) => setTimeout(r, 200));
        if (i % 10 === 9) await ask(); // and again, should the first not have reached the cell
      }
      expect(c2.log()).toMatch(/celld ownership record lost/);
      await stop(c2.p);
      // the repair in celld's guarantees.md: a released record at the newest epoch
      const newest = Math.max(
        ...(await store.list(`cells/${scope}/ltx/`)).map((k) =>
          Number(/\/ltx\/e(\d+)\//.exec(k)![1]),
        ),
      );
      await store.put(own, new TextEncoder().encode(JSON.stringify({ node: "", epoch: newest })));
      // after the 10 s refusal, a node takes the cell at the next epoch, with its state
      await new Promise((r) => setTimeout(r, 10_500));
      expect(
        await until(
          () => w.inc(),
          (r) => "n" in r,
          10_000,
        ),
      ).toEqual({ n: 3 });
    } finally {
      await w.close();
    }
    const c3 = await celldDev(dir);
    try {
      expect(
        await until(
          () => inc((u) => fetch(c3.base + u)),
          (r) => "n" in r,
          15_000,
        ),
      ).toEqual({ n: 4 });
    } finally {
      await stop(c3.p);
    }
  }, 120_000);
});

// Without celld: the local deadline. A node whose clock passes its lease's validity (a paused
// process resuming late) refuses to acknowledge — before anyone else could take over.
class Counter extends DurableObject {
  bump() {
    const n = (this.ctx.storage.kv.get<number>("n") ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    return n;
  }
}
describe("P11i self-fencing at the lease deadline", () => {
  it("writes are refused once now() passes the lease's validity", async () => {
    let skew = 0;
    const bucket = celldBucket(memoryObjectStore(), {
      node: "n",
      leaseTtlMs: 3_000,
      now: () => Date.now() + skew,
    });
    const rt = createCellRuntime({
      worker: { Counter, default: {} },
      durableObjects: { C: { className: "Counter" } },
      openSql: nodeSqliteOpener(),
      storage: bucket,
    });
    const stub = (rt.env.C as any).getByName("c");
    expect(await runInDurableObject(stub, (o: Counter) => o.bump())).toBe(1);
    skew = 5_000; // the process "slept" past its lease
    await expect(runInDurableObject(stub, (o: Counter) => o.bump())).rejects.toThrow(
      /lapsed|deadline|lost/,
    );
    await rt.close();
  });

  // statewalker/statewalker-root#51: a renewal that lands after the local deadline (a slow
  // bucket write: celld holding the shared SQLite file, a slow S3 PUT) fences the node's cells.
  // The node still renews, so the next event takes the cell again at the next epoch. It used to
  // fail: the fenced host's release (own.json → released) raced the new host's compare-and-swap
  // claim, the claim lost, and the cell was refused as "owned by another node" — then left
  // released for celld to take (p11i live hand-over, intermittently in CI).
  it("a node fenced by a late renewal takes its cell again on the next event", async () => {
    const mem = memoryObjectStore();
    let slowLeasePut = 0;
    const store: ObjectStore = {
      get: (k) => mem.get(k),
      list: (p) => mem.list(p),
      delete: (k) => mem.delete(k),
      put: async (k, b, c, a) => {
        if (slowLeasePut && k.startsWith("nodes/")) {
          const ms = slowLeasePut;
          slowLeasePut = 0;
          await new Promise((r) => setTimeout(r, ms));
        }
        return mem.put(k, b, c, a);
      },
    };
    const bucket = celldBucket(store, { node: "n", leaseTtlMs: 3_000 });
    const rt = createCellRuntime({
      worker: { Counter, default: {} },
      durableObjects: { C: { className: "Counter" } },
      openSql: nodeSqliteOpener(),
      storage: bucket,
    });
    const stub = (rt.env.C as any).getByName("c");
    expect(await runInDurableObject(stub, (o: Counter) => o.bump())).toBe(1);
    const fenced = new Promise<unknown>((r) =>
      bucket.ownership.tryAcquire("C/probe").then((l) => l?.lost.addEventListener("abort", r)),
    );
    slowLeasePut = 2_500; // the next renewal lands after the deadline (ttl 3 s → 2.25 s)
    await fenced;
    await new Promise((r) => setTimeout(r, 2_500)); // the late renewal lands; renewals go on
    expect(await runInDurableObject(stub, (o: Counter) => o.bump())).toBe(2);
    const own = await mem.list("cells/");
    const rec = own.find((k) => k.endsWith("/own.json") && !k.includes("probe"))!;
    const { node, epoch } = JSON.parse(new TextDecoder().decode((await mem.get(rec))!.body));
    expect({ node, epoch }).toEqual({ node: "n", epoch: 2 });
    // a cell taken after the lapse is fenced by the next one (not by the spent signal)
    const later = await bucket.ownership.tryAcquire("C/probe");
    expect(later?.lost.aborted).toBe(false);
    await rt.close();
  }, 20_000);

  it("a node keeps renewing after a failed renewal and takes its cell again", async () => {
    const mem = memoryObjectStore();
    let failLeasePut = false;
    const store: ObjectStore = {
      get: (k) => mem.get(k),
      list: (p) => mem.list(p),
      delete: (k) => mem.delete(k),
      put: (k, b, c, a) => {
        if (failLeasePut && k.startsWith("nodes/")) {
          failLeasePut = false;
          return Promise.reject(new Error("bucket unavailable"));
        }
        return mem.put(k, b, c, a);
      },
    };
    const bucket = celldBucket(store, { node: "n", leaseTtlMs: 3_000 });
    const rt = createCellRuntime({
      worker: { Counter, default: {} },
      durableObjects: { C: { className: "Counter" } },
      openSql: nodeSqliteOpener(),
      storage: bucket,
    });
    const stub = (rt.env.C as any).getByName("c");
    expect(await runInDurableObject(stub, (o: Counter) => o.bump())).toBe(1);
    const lease = await bucket.ownership.tryAcquire("C/probe");
    const fenced = new Promise((r) => lease!.lost.addEventListener("abort", r));
    failLeasePut = true;
    await fenced; // the failed renewal fenced the node's cells
    await new Promise((r) => setTimeout(r, 1_500)); // the next renewal lands
    expect(await runInDurableObject(stub, (o: Counter) => o.bump())).toBe(2);
    await rt.close();
  }, 20_000);

  // Review of statewalker/cellb.dev#177: renewals go on after a failure, so a cell taken again
  // after one fence must be fenced by the next lapse too — or a late renewal would make its
  // writes acknowledged again after its node record expired and another node took the cell.
  it("a cell taken again after a failed renewal is fenced by the next lapse (no split brain)", async () => {
    // Every step waits for the event it depends on, not for a time (statewalker/cellb.dev#212:
    // fixed sleeps failed this test under load).
    const mem = memoryObjectStore();
    let failLeasePut = false;
    let holdLeasePut: Promise<void> | undefined;
    let held: (() => void) | undefined;
    const store: ObjectStore = {
      get: (k) => mem.get(k),
      list: (p) => mem.list(p),
      delete: (k) => mem.delete(k),
      put: async (k, b, c, a) => {
        if (k.startsWith("nodes/")) {
          if (failLeasePut) {
            failLeasePut = false;
            throw new Error("bucket unavailable");
          }
          const hold = holdLeasePut;
          if (hold) {
            holdLeasePut = undefined;
            held?.();
            await hold; // this renewal lands only when the test releases it
          }
        }
        return mem.put(k, b, c, a);
      },
    };
    const bucket = celldBucket(store, { node: "n", leaseTtlMs: 3_000 });
    const rt = createCellRuntime({
      worker: { Counter, default: {} },
      durableObjects: { C: { className: "Counter" } },
      openSql: nodeSqliteOpener(),
      storage: bucket,
    });
    const stub = (rt.env.C as any).getByName("c");
    const record = async () =>
      JSON.parse(new TextDecoder().decode((await mem.get("nodes/n.json"))!.body)) as {
        expires_ms: number;
      };
    const lostOf = (l: { lost: AbortSignal } | undefined) =>
      new Promise((r) => l!.lost.addEventListener("abort", r));
    const step = <T>(label: string, p: Promise<T>) =>
      Promise.race([
        p,
        new Promise<T>((_, j) =>
          setTimeout(() => j(new Error(`STEP ${label} did not happen`)), 8_000),
        ),
      ]);
    expect(await runInDurableObject(stub, (o: Counter) => o.bump())).toBe(1);
    const fenced = lostOf(await bucket.ownership.tryAcquire("C/probe"));
    // The next renewal is held from the moment it starts: it will land late.
    let release!: () => void;
    holdLeasePut = new Promise<void>((r) => (release = r));
    const renewalStarted = new Promise<void>((r) => (held = r));
    failLeasePut = true;
    await step("fenced", fenced); // a failed renewal fenced the node; its deadline is still ahead
    expect(
      await step(
        "bump2",
        runInDurableObject(stub, (o: Counter) => o.bump()),
      ),
    ).toBe(2); // taken again
    const refenced = lostOf(await bucket.ownership.tryAcquire("C/probe2"));
    await step("renewalStarted", renewalStarted); // the renewal is on its way, and held
    await step("refenced", refenced); // the deadline fenced the cell taken again
    const expiresMs = (await record()).expires_ms;
    await until(
      async () => Date.now(),
      (t) => t > expiresMs,
      10_000,
    ); // the node's record has expired
    const rec = (await mem.list("cells/")).find(
      (k) => k.endsWith("/own.json") && !k.includes("probe"),
    )!;
    const { epoch } = JSON.parse(new TextDecoder().decode((await mem.get(rec))!.body));
    // a live celld node takes the cell over (our node record has expired)
    const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
    await mem.put("nodes/celld.json", json({ node: "celld", expires_ms: Date.now() + 60_000 }));
    await mem.put(rec, json({ node: "celld", epoch: epoch + 1 }));
    release(); // the late renewal lands
    await until(
      async () => (await record()).expires_ms,
      (e) => e !== expiresMs,
      10_000,
    );
    await expect(runInDurableObject(stub, (o: Counter) => o.bump())).rejects.toThrow(
      /owned by another node/,
    );
    await rt.close();
  }, 30_000);
});
