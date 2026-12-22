import { describe, expect, it } from "vitest";
import { sahpoolOpener } from "../src/adapters/wasm-sqlite.js";
import { DurableObject } from "../src/core/durable-object.js";
import { createCellRuntime } from "../src/index.js";

// sahpoolOpener (src/adapters/wasm-sqlite.ts) keeps cells' OPFS pool ahead of need. Each new
// slot is an OPFS file with a sync access handle, made one at a time, and once a worker is busy
// each takes seconds: a pool that grew only once full, by doubling, left a cell waiting for
// minutes (32 Flue conversations in one browser worker stalled). Here the pool is a fake around
// SQLite WASM's in-memory databases: its slots are counted, and growing it is recorded.
const sqlite = async () =>
  ((await import("@sqlite.org/sqlite-wasm")).default as any)({ print() {}, printErr() {} });

async function fakePool(
  initialCapacity: number,
  opts: {
    slowSteps?: boolean;
    stall?: (call: number) => boolean;
    /** These `addCapacity` calls reject (a transient OPFS error). */
    reject?: (call: number) => boolean;
    /** `addCapacity` and `reserveMinimumCapacity` reject (no OPFS quota left), or add nothing. */
    cannotGrow?: "reject" | "nothing";
    /** An older SQLite WASM build: no `addCapacity`, only `reserveMinimumCapacity`. */
    older?: boolean;
    stallMs?: number;
    /** The pool's file calls workerd's layout uses (export, import, unlink). */
    layout?: boolean;
  } = {},
) {
  const s = await sqlite();
  const files = new Set<string>();
  const growths: { from: number; to: number }[] = [];
  let capacity = initialCapacity;
  let db = 0;
  let release: (() => void) | undefined;
  let pending: Promise<void> | undefined;
  let calls = 0;
  let requests = 0;
  const later = () => {
    if (!opts.slowSteps) return new Promise((r) => setTimeout(r, 1));
    pending ??= new Promise<void>((r) => {
      release = () => {
        pending = undefined;
        r();
      };
    });
    return pending;
  };
  const pool = {
    OpfsSAHPoolDb: class extends s.oo1.DB {
      constructor(path: string) {
        if (!files.has(path) && files.size >= capacity) throw new Error("SAH pool is full");
        super(`file:/pool-${db++}?vfs=memdb`, "c");
        files.add(path);
      }
    },
    getCapacity: () => capacity,
    getFileCount: () => files.size,
    getFileNames: () => [...files],
    // Slots arrive later, as OPFS handles do (or when the test lets them, with `slowSteps`).
    reserveMinimumCapacity: async (min: number) => {
      requests++;
      await later();
      if (opts.cannotGrow === "reject") throw new Error("QuotaExceededError");
      if (opts.cannotGrow === "nothing") return capacity;
      if (min > capacity) {
        growths.push({ from: capacity, to: min });
        capacity = min;
      }
      return capacity;
    },
    addCapacity: async (n: number) => {
      // A slot whose OPFS handle never comes (seen in Chromium with 32 Flue conversations).
      requests++;
      const call = calls++;
      if (opts.stall?.(call)) return new Promise<number>(() => {});
      await later();
      if (opts.reject?.(call)) throw new Error("transient");
      if (opts.cannotGrow === "reject") throw new Error("QuotaExceededError");
      if (opts.cannotGrow === "nothing") return capacity;
      growths.push({ from: capacity, to: capacity + n });
      capacity += n;
      return capacity;
    },
  };
  if (opts.older) delete (pool as { addCapacity?: unknown }).addCapacity;
  if (opts.layout)
    Object.assign(pool, {
      exportFile: () => new Uint8Array(0),
      importDb: (name: string) => files.add(name),
      unlink: (name: string) => files.delete(name),
    });
  const sqlite3 = { ...s, installOpfsSAHPoolVfs: async () => pool };
  const openSql = await sahpoolOpener(sqlite3 as never, {
    initialCapacity,
    ...(opts.stallMs !== undefined && { stallMs: opts.stallMs }),
  });
  /** Lets the pool's background growth finish. */
  const settle = async () => {
    for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 2));
  };
  /** Opens a cell as the runtime does: room first, then the database. */
  const openCell = async (key: string) => {
    await openSql.room?.(key);
    return openSql(key);
  };
  /** The journal SQLite makes in the pool at the cell's first write. */
  const write = (key: string) => files.add(`/${key}.sqlite-journal`);
  return {
    openSql,
    openCell,
    write,
    settle,
    growths,
    files,
    capacity: () => capacity,
    /** Requests made to grow the pool. */
    requests: () => requests,
    /** Completes the growth step waiting with `slowSteps`. */
    step: async () => {
      release?.();
      release = undefined;
      for (let i = 0; i < 10; i++) await Promise.resolve();
    },
  };
}

describe("P46 the cells' OPFS pool grows ahead of need", () => {
  it("counts the journals open cells will make, before they make them", async () => {
    const p = await fakePool(16);
    for (let i = 0; i < 8; i++) await p.openCell(`c${i}`);
    await p.settle();
    // 8 databases and 8 journals to come: 16 slots, with two thirds of the pool free.
    expect(p.capacity()).toBeGreaterThanOrEqual(48);
    for (let i = 0; i < 8; i++) p.write(`c${i}`);
    expect(p.files.size).toBe(16);
    expect(p.capacity() - p.files.size).toBeGreaterThanOrEqual(p.capacity() / 2);
  });

  it("a cell that waits for room waits for one step of slots, not a doubling", async () => {
    const p = await fakePool(64);
    // 31 cells with their journals: 62 slots of 64, as if the background growth were behind.
    for (let i = 0; i < 31; i++) {
      p.openSql(`c${i}`);
      p.write(`c${i}`);
    }
    await p.settle();
    p.growths.length = 0;
    const before = p.capacity();
    await p.openCell("late");
    // A step's slots are asked for one at a time, in parallel: never more than 16 per step.
    for (const g of p.growths) expect(g.to - g.from).toBe(1);
    expect(p.capacity() - before).toBeLessThanOrEqual(16 * Math.ceil(p.growths.length / 16));
    expect(p.capacity()).toBeGreaterThanOrEqual(before);
  });

  it("a cell waits for what it needed when it asked, not for later reservations", async () => {
    const p = await fakePool(2, { slowSteps: true });
    let first = false;
    const a = p.openSql.room?.("a")?.then(() => {
      first = true;
    });
    // Ten more cells reserve while the first step is under way.
    for (let i = 0; i < 10; i++) void p.openSql.room?.(`later-${i}`);
    await p.step();
    expect(p.capacity()).toBeGreaterThanOrEqual(3);
    expect(first).toBe(true);
    await a;
  });

  // statewalker/cellb.dev#396: one `addCapacity(1)` of a growth step never settled in Chromium
  // (its createSyncAccessHandle never resolved). The step waited for all 16, every cell waiting
  // for room waited on the step, and 32 Flue conversations hung, though the 15 slots that came
  // were more than they needed. A stalled slot now costs that slot, not the pool.
  it("a slot that never comes does not hold back cells the other slots have room for", async () => {
    const p = await fakePool(64, { stall: (call) => call === 0, stallMs: 50 });
    for (let i = 0; i < 31; i++) {
      p.openSql(`c${i}`);
      p.write(`c${i}`);
    }
    const within = <T>(what: Promise<T>, ms = 2000) =>
      Promise.race([
        what,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms),
        ),
      ]);
    // Each of these needs the pool to grow, past the slot that never comes.
    for (let i = 0; i < 20; i++) {
      await within(p.openCell(`late-${i}`));
      p.write(`late-${i}`);
    }
    expect(p.files.size).toBe(2 * 51);
    expect(p.capacity()).toBeGreaterThanOrEqual(p.files.size);
  });

  const within = <T>(what: Promise<T> | undefined, ms = 2000) =>
    Promise.race([
      Promise.resolve(what).then(
        () => "settled",
        () => "settled",
      ),
      new Promise<string>((r) => setTimeout(() => r("still waiting"), ms)),
    ]);

  // A pool that cannot grow (no OPFS quota left) must not keep asking: the open then fails with
  // "SAH pool is full", as before.
  for (const cannotGrow of ["reject", "nothing"] as const)
    for (const older of [false, true])
      it(`a pool that cannot grow (${cannotGrow}${older ? ", older build" : ""}) stops asking`, async () => {
        // Two files of two slots: the next cell needs three more.
        const p = await fakePool(2, { cannotGrow, older });
        p.openSql("a");
        p.write("a");
        expect(await within(p.openSql.room?.("b"))).toBe("settled");
        await p.settle();
        const asked = p.requests();
        expect(asked).toBeLessThanOrEqual(older ? 2 : 32);
        await p.settle();
        expect(p.requests()).toBe(asked);
      });

  // Slots already asked for count toward what is needed: ten cells at once do not each ask.
  for (const older of [false, true])
    it(`cells asking at once get what they need, not more${older ? " (older build)" : ""}`, async () => {
      const p = await fakePool(2, { older });
      await Promise.all(Array.from({ length: 10 }, (_, i) => p.openSql.room?.(`c${i}`)));
      // 10 cells × 3 slots = 30, with no slot asked for twice.
      await p.settle();
      expect(p.capacity()).toBeGreaterThanOrEqual(30);
      expect(p.capacity()).toBeLessThanOrEqual(32);
    });

  // A pool whose every slot request stalls cannot grow either: waiters stop, instead of asking
  // for a new batch of slots each time the last one stalled.
  it("a pool whose slot requests all stall stops asking", async () => {
    const p = await fakePool(2, { stall: () => true, stallMs: 50 });
    p.openSql("a");
    p.write("a");
    expect(await within(p.openSql.room?.("b"))).toBe("settled");
    expect(p.requests()).toBeLessThanOrEqual(16);
  });

  // One request that fails among others that bring slots is not a pool that cannot grow: the
  // cells waiting for room still get it, and open.
  it("one transient failure among parallel requests does not stop the growth", async () => {
    const p = await fakePool(2, { reject: (call) => call === 0 });
    p.openSql("a");
    p.write("a");
    const keys = Array.from({ length: 20 }, (_, i) => `c${i}`);
    await Promise.all(keys.map((k) => p.openSql.room?.(k)));
    const failed: string[] = [];
    for (const k of keys)
      try {
        p.openSql(k);
        p.write(k);
      } catch {
        failed.push(k);
      }
    expect(failed).toEqual([]);
  });

  it("a cell that reopens without room still makes the pool grow", async () => {
    const p = await fakePool(2);
    // Two cells fill the pool without asking for room (as a hibernated cell reopens).
    p.openSql("a");
    expect(() => p.openSql("b")).not.toThrow();
    expect(() => p.openSql("c")).toThrow(/SAH pool is full/);
    await p.settle();
    expect(p.capacity()).toBeGreaterThan(2);
    expect(() => p.openSql("c")).not.toThrow();
  });

  it("a closed cell no longer counts, and closing an older driver keeps the newer one", async () => {
    const p = await fakePool(16);
    const old = await p.openCell("c");
    await p.settle();
    const grown = p.growths.length;
    // The same cell opened again before the old driver is closed.
    const again = p.openSql("c");
    old.close();
    // `c` is still open and counted: its journal (1) and database (1) need 2, and 3 * 2 fit.
    await p.openCell("d");
    await p.settle();
    expect(p.growths.length).toBe(grown);
    again.close();
  });
});

// In workerd's format each namespace keeps its alarms in its own metadata.sqlite, which the
// runtime opens at start, as workerd serve does (statewalker/cellb.dev#274). The Matrix
// homeserver (8 classes, 2 Workflows, KV, D1) made more of them, with their journals, than a new
// pool's 16 slots: its runtime failed to start ("SAH pool is full"), each time it was started
// again. The pool now grows for them before the runtime opens them.
describe("P46 a project's namespaces in workerd's layout", () => {
  it("the pool grows for each namespace's metadata.sqlite before the runtime opens it", async () => {
    const p = await fakePool(16, { layout: true });
    const classes: Record<string, unknown> = {};
    const durableObjects: Record<string, { className: string }> = {};
    for (let i = 0; i < 20; i++) {
      classes[`C${i}`] = class extends DurableObject {
        hi() {
          return i;
        }
      };
      durableObjects[`B${i}`] = { className: `C${i}` };
    }
    const rt = createCellRuntime({
      worker: { ...classes, default: {} },
      durableObjects,
      scriptName: "pool",
      openSql: p.openSql,
      format: "workerd",
    });
    try {
      const metadata = Array.from({ length: 20 }, (_, i) => `/pool-C${i}/metadata.sqlite`);
      for (let n = 0; n < 20 && !metadata.every((m) => p.files.has(m)); n++) await p.settle();
      expect(metadata.filter((m) => !p.files.has(m))).toEqual([]);
      expect(p.capacity()).toBeGreaterThanOrEqual(p.files.size);
      for (let i = 0; i < 20; i++) {
        // biome-ignore lint/suspicious/noExplicitAny: a namespace of the runtime
        const stub = (rt.env[`B${i}`] as any).getByName("a");
        expect(await stub.hi()).toBe(i);
      }
    } finally {
      await rt.close();
    }
  });
});

// statewalker/cellb.dev#468: a project closed while its pool grew in the background, then loaded
// again in the same worker, failed with "no such vfs". SQLite WASM's pool counts as paused when it
// holds no access handles: pausing it while a slot was still being made left the late slot's
// handle in a pool whose VFS was unregistered, which then no longer counted as paused, so the
// next opener did not register it again. This fake keeps those rules.
describe("P46 a pool released while it grows", () => {
  async function pausablePool() {
    const s = await sqlite();
    let registered = true;
    let handles = 4; // the slots' access handles, held while the pool runs
    let capacity = 4;
    const files = new Set<string>();
    const pendingSlots: (() => void)[] = [];
    let db = 0;
    const pool = {
      OpfsSAHPoolDb: class extends s.oo1.DB {
        constructor(path: string) {
          if (!registered) throw new Error("SQLITE_ERROR: no such vfs: cellb");
          if (!files.has(path) && files.size >= capacity) throw new Error("SAH pool is full");
          super(`file:/pausable-${db++}?vfs=memdb`, "c");
          files.add(path);
        }
      },
      getCapacity: () => capacity,
      getFileCount: () => files.size,
      getFileNames: () => [...files],
      reserveMinimumCapacity: async (min: number) => Math.max(capacity, min),
      // A slot's handle arrives when the test lets it, into the pool as it is then.
      addCapacity: (n: number) =>
        new Promise<number>((done) =>
          pendingSlots.push(() => {
            handles += n;
            capacity += n;
            done(capacity);
          }),
        ),
      pauseVfs() {
        if (handles > 0) {
          registered = false;
          handles = 0;
        }
      },
      isPaused: () => handles === 0,
      async unpauseVfs() {
        if (handles === 0) {
          handles = capacity;
          registered = true;
        }
      },
    };
    const sqlite3 = {
      ...s,
      capi: { ...s.capi, sqlite3_vfs_find: () => (registered ? 1 : 0) },
      installOpfsSAHPoolVfs: async () => pool,
    };
    return {
      sqlite3,
      /** Lets every slot asked for so far arrive. */
      slotsArrive: async () => {
        for (const arrive of pendingSlots.splice(0)) arrive();
        for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 1));
      },
      asked: () => pendingSlots.length,
    };
  }

  it("is paused once its growth settles, and the next opener in the worker opens its cells", async () => {
    const p = await pausablePool();
    const first = await sahpoolOpener(p.sqlite3 as never, { initialCapacity: 4 });
    // Two cells open: the pool grows in the background, its slots not there yet.
    const cells = [first("c0"), first("c1")];
    expect(p.asked()).toBeGreaterThan(0);
    for (const cell of cells) cell.close();
    first.release();
    await p.slotsArrive();
    // The project is loaded again in the same worker.
    const second = await sahpoolOpener(p.sqlite3 as never, { initialCapacity: 4 });
    const again = second("c0");
    again.close();
    second.release();
  });

  it("opens again after a slot that came only once the release stopped waiting for it", async () => {
    const p = await pausablePool();
    const first = await sahpoolOpener(p.sqlite3 as never, { initialCapacity: 4, stallMs: 20 });
    for (const cell of [first("c0"), first("c1")]) cell.close();
    first.release();
    // The release pauses the pool after `stallMs`, its slots still not there; then they come.
    await new Promise((r) => setTimeout(r, 60));
    await p.slotsArrive();
    const second = await sahpoolOpener(p.sqlite3 as never, { initialCapacity: 4 });
    second("c0").close();
    second.release();
  });

  it("does not wait for a release still waiting for its slots: the pool is wanted again", async () => {
    const p = await pausablePool();
    const first = await sahpoolOpener(p.sqlite3 as never, { initialCapacity: 4 });
    for (const cell of [first("c0"), first("c1")]) cell.close();
    first.release();
    const opened = await Promise.race([
      sahpoolOpener(p.sqlite3 as never, { initialCapacity: 4 }),
      new Promise((r) => setTimeout(() => r("waited"), 200)),
    ]);
    expect(opened).not.toBe("waited");
    const second = opened as Awaited<ReturnType<typeof sahpoolOpener>>;
    second("c0").close();
    // The slots asked for by the first opener come later: the pool stays the second's.
    await p.slotsArrive();
    second("c1").close();
    second.release();
  });
});
