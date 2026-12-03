import type { ChildProcess } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it, vi } from "vitest";
import { celldBucket, type OpenCellSql, wasmMemoryOpener } from "../src/index.js";
import { loadNodeProject, nodeSqliteOpener, sqliteObjectStore } from "../src/node.js";
import { type CelldDev, startCelldDev } from "../test/celld-dev.js";

// Interop the way it is meant to be used: celld and cellb share ONE bucket (celld dev's
// objects.sqlite3) and hand cells over through celld's own ownership protocol — own.json
// epochs, node leases — with no manual step. Each project: celld, then cellb, then
// celld again; the state continues on each side.
/**
 * CellB's node lease here. With 3 s (valid 2.25 s, renewed every 1 s) an event-loop stall under the
 * suite's parallel load let it lapse ("lease lapsed", statewalker/cellb.dev#255); the bucket's
 * store blocks the loop too while it waits for a lock (up to 5 s). No test here waits for a CellB
 * lease to expire: each closes cleanly and releases its cells.
 */
const LEASE_MS = 10_000;
const CELLD = process.env.CELLD_BIN;
// The tests run 4 at a time: each has its own project dir, so its own bucket
// (.celld/dev/objects.sqlite3), node records and leases, and its own celld port.
vi.setConfig({ maxConcurrency: 4 });

const celldDev = (dir: string): Promise<CelldDev> => startCelldDev(dir);
const stop = (p: ChildProcess) =>
  new Promise<void>((r) => {
    if (p.exitCode !== null || p.signalCode !== null) return r();
    p.once("exit", () => r());
    p.kill("SIGTERM");
  });

const wasm = async (): Promise<OpenCellSql> =>
  wasmMemoryOpener(
    await ((await import("@sqlite.org/sqlite-wasm")).default as any)({ print() {}, printErr() {} }),
  );

/** celld (steps) → cellb (steps) → celld (steps); each step's answer is compared. */
async function roundTrip(
  project: string,
  driver: "node" | "wasm" | "node-wal",
  steps: { celld1: [string, unknown][]; cellb: [string, unknown][]; celld2: [string, unknown][] },
) {
  const dir = join(mkdtempSync(join(tmpdir(), "one-bucket-")), "p");
  cpSync(project, dir, { recursive: true });
  // A step is "/path" or "METHOD /path [body]".
  const answer = async (
    fetcher: (path: string, init?: RequestInit) => Promise<Response>,
    step: string,
  ) => {
    const m = /^(GET|POST|PUT|DELETE) (\S+)(?: (.*))?$/s.exec(step);
    const text = await (
      await (m ? fetcher(m[2], { method: m[1], body: m[3] }) : fetcher(step))
    ).text();
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };
  // celld may refuse a request with "predecessor recovery in progress" while it recovers the
  // previous run's state: a celld step refused that way (before any code ran) is retried.
  const celldAnswer = async (path: string) => {
    let got: unknown;
    for (let i = 0; i < 40; i++) {
      got = await answer((p, init) => fetch(celld.base + p, init), path);
      if (got !== "predecessor recovery in progress") break;
      await new Promise((r2) => setTimeout(r2, 500));
    }
    return got;
  };
  let celld = await celldDev(dir);
  try {
    for (const [path, want] of steps.celld1) expect(await celldAnswer(path)).toEqual(want);
  } finally {
    await stop(celld.p);
  }

  const { runtime } = await loadNodeProject(dir, {
    openSql:
      driver === "node"
        ? nodeSqliteOpener()
        : driver === "node-wal" // file-backed, WAL page capture
          ? nodeSqliteOpener(mkdtempSync(join(tmpdir(), "wal-cells-")), { pageCapture: true })
          : await wasm(),
    files: new MemFilesApi(),
    storage: celldBucket(sqliteObjectStore(join(dir, ".celld/dev/objects.sqlite3")), {
      node: "cellb-test",
      leaseTtlMs: LEASE_MS,
    }),
  });
  const fetchW = (p: string, init?: RequestInit) =>
    runtime.fetch(new Request(`http://w${p}`, init));
  // celld's node lease may still be live for a moment: a refused step ("owned by another
  // node", before any code ran) is retried until the hand-over.
  for (const [path, want] of steps.cellb) {
    let got: unknown;
    for (let i = 0; i < 40; i++) {
      got = await answer(fetchW, path);
      if (!(typeof got === "string" && got.includes("owned by another"))) break;
      await new Promise((r2) => setTimeout(r2, 500));
    }
    expect(got, JSON.stringify(got)).toEqual(want);
  }
  await runtime.close(); // then the bucket and its store: a clean close, celld takes the cells at once

  celld = await celldDev(dir);
  try {
    for (const [path, want] of steps.celld2) {
      const got = await celldAnswer(path);
      expect(
        got,
        celld
          .log()
          .split("\n")
          .filter((l) => /restore|ltx|error/i.test(l))
          .slice(-15)
          .join("\n"),
      ).toEqual(want);
    }
  } finally {
    await stop(celld.p);
  }
}

const examples = resolve(__dirname, "../conformance/celld-examples");
const ours = resolve(__dirname, "../conformance/projects");
const valuesRead = () =>
  JSON.parse(readFileSync(resolve(__dirname, "../conformance/golden/kv-values.json"), "utf8"))
    .transcript[1].body;

describe.skipIf(!CELLD)(
  "P11f celld ⇄ cellb through one bucket (celld's ownership protocol)",
  { concurrent: true },
  () => {
    for (const driver of ["node", "wasm", "node-wal"] as const) {
      it(
        `counter (${driver})`,
        () =>
          roundTrip(join(examples, "counter"), driver, {
            celld1: [["/increment?name=a", { n: 1, url: expect.any(String) }]],
            cellb: [["/increment?name=a", { n: 2, url: expect.any(String) }]],
            celld2: [["/increment?name=a", { n: 3, url: expect.any(String) }]],
          }),
        120_000,
      );

      it(
        `a facet's state (${driver})`,
        () =>
          roundTrip(join(ours, "facet-store"), driver, {
            celld1: [["/", { facet: 1, parent: 1 }]],
            cellb: [["/", { facet: 2, parent: 2 }]],
            celld2: [["/", { facet: 3, parent: 3 }]],
          }),
        120_000,
      );

      it(
        `celld's facets example — a Worker-Loader facet (${driver})`,
        () =>
          roundTrip(join(examples, "facets"), driver, {
            celld1: [["/", "0:hello, facet"]],
            cellb: [["/", "1:hello, facet"]],
            celld2: [["/", "2:hello, facet"]],
          }),
        120_000,
      );

      it(
        `stored values of every kind (${driver})`,
        () =>
          roundTrip(join(ours, "kv-values"), driver, {
            celld1: [["/write", "written"]],
            cellb: [
              ["/read", valuesRead()],
              ["/write", "written"],
            ],
            celld2: [["/read", valuesRead()]],
          }),
        120_000,
      );
    }

    // Alarms cross through celld's wake index: an alarm armed on one side fires on the other.
    it("an alarm armed in cellb fires in celld", async () => {
      const dir = join(mkdtempSync(join(tmpdir(), "alarm-a-")), "alarm");
      cpSync(join(examples, "alarm"), dir, { recursive: true });
      let celld = await celldDev(dir); // creates the bucket (deploy), no alarm yet
      expect(await (await fetch(`${celld.base}/`)).json()).toEqual({
        fires: 0,
        pendingAlarm: null,
      });
      await stop(celld.p);
      const { runtime } = await loadNodeProject(dir, {
        openSql: nodeSqliteOpener(),
        files: new MemFilesApi(),
        storage: celldBucket(sqliteObjectStore(join(dir, ".celld/dev/objects.sqlite3")), {
          node: "cellb-test",
          leaseTtlMs: LEASE_MS,
        }),
      });
      let armed: any;
      for (let i = 0; i < 40; i++) {
        armed = await (await runtime.fetch(new Request("http://w/arm"))).text();
        if (!armed.includes("owned by another")) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(JSON.parse(armed).armed).toBe(true);
      await runtime.close(); // before the alarm is due; closes the bucket and its store
      const after = sqliteObjectStore(join(dir, ".celld/dev/objects.sqlite3"));
      expect((await after.list("wake/entries/")).length).toBeGreaterThan(0);
      after.close();
      celld = await celldDev(dir);
      try {
        let got: any;
        for (let i = 0; i < 30; i++) {
          got = await (await fetch(`${celld.base}/`)).json();
          if (got.fires) break;
          await new Promise((r) => setTimeout(r, 500));
        }
        expect(
          got,
          celld
            .log()
            .split("\n")
            .filter((l) => /wake|alarm/i.test(l))
            .slice(-10)
            .join("\n"),
        ).toEqual({ fires: 1, pendingAlarm: null });
      } finally {
        await stop(celld.p);
      }
    }, 120_000);

    it("an alarm armed in celld fires in cellb", async () => {
      const dir = join(mkdtempSync(join(tmpdir(), "alarm-b-")), "alarm");
      cpSync(join(examples, "alarm"), dir, { recursive: true });
      const celld = await celldDev(dir);
      expect((await (await fetch(`${celld.base}/arm`)).json()).armed).toBe(true);
      await stop(celld.p); // before the alarm is due (2 s)
      const { runtime } = await loadNodeProject(dir, {
        openSql: nodeSqliteOpener(),
        files: new MemFilesApi(),
        storage: celldBucket(sqliteObjectStore(join(dir, ".celld/dev/objects.sqlite3")), {
          node: "cellb-test",
          leaseTtlMs: LEASE_MS,
        }),
      });
      try {
        let got: any;
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 500));
          const text = await (await runtime.fetch(new Request("http://w/"))).text();
          if (text.includes("owned by another")) continue;
          got = JSON.parse(text);
          if (got.fires) break;
        }
        expect(got).toEqual({ fires: 1, pendingAlarm: null });
      } finally {
        await runtime.close();
      }
    }, 120_000);

    it("a failing alarm's retries continue across runtimes (retry count in the alarm row)", async () => {
      const dir = join(mkdtempSync(join(tmpdir(), "alarm-retry-")), "alarm-retry");
      cpSync(join(ours, "alarm-retry"), dir, { recursive: true });
      // celld: armed in 300 ms; the first attempt (retryCount 0) fails and is rescheduled. celld
      // stops once it has failed at least once and the alarm is still pending: under load it may
      // have run its first retry too (statewalker/cellb.dev#255). Either way the count goes on.
      const celld = await celldDev(dir);
      await fetch(`${celld.base}/arm?in=300`);
      let before: { attempts: number[]; done: unknown; pending: boolean } | undefined;
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 100));
        before = await (await fetch(`${celld.base}/`)).json();
        if (before && before.attempts.length > 0) break;
      }
      await stop(celld.p);
      expect(before?.pending).toBe(true);
      expect(before?.done).toBeNull();
      expect([[0], [0, 1]]).toContainEqual(before?.attempts);
      // cellb finds the retry in the wake index and continues the count.
      const { runtime } = await loadNodeProject(dir, {
        openSql: nodeSqliteOpener(),
        files: new MemFilesApi(),
        storage: celldBucket(sqliteObjectStore(join(dir, ".celld/dev/objects.sqlite3")), {
          node: "cellb-test",
          leaseTtlMs: LEASE_MS,
        }),
      });
      try {
        let got: any;
        for (let i = 0; i < 60; i++) {
          await new Promise((r) => setTimeout(r, 500));
          const text = await (await runtime.fetch(new Request("http://w/"))).text();
          if (text.includes("owned by another")) continue;
          got = JSON.parse(text);
          if (got.done) break;
        }
        expect(got).toEqual({
          attempts: [0, 1, 2],
          done: { retryCount: 2, isRetry: true },
          pending: false,
        });
      } finally {
        await runtime.close();
      }
    }, 120_000);

    for (const driver of ["node", "wasm"] as const) {
      it(
        `D1: a guestbook continues across runtimes (${driver})`,
        () =>
          roundTrip(join(examples, "d1"), driver, {
            celld1: [['POST / {"name":"celld","message":"first"}', { id: 1, changes: 1 }]],
            cellb: [
              ["/count", { count: 1 }],
              ['POST / {"name":"cellb","message":"second"}', { id: 2, changes: 1 }],
            ],
            celld2: [
              ["/count", { count: 2 }],
              ['POST / {"name":"celld","message":"third"}', { id: 3, changes: 1 }],
            ],
          }),
        120_000,
      );

      it(
        `KV: values continue across runtimes (${driver})`,
        () =>
          roundTrip(join(examples, "kv"), driver, {
            celld1: [["PUT /greeting hello from celld", ""]],
            cellb: [
              ["/greeting", "hello from celld"],
              ["PUT /greeting hello from cellb", ""],
            ],
            celld2: [["/greeting", "hello from cellb"]],
          }),
        120_000,
      );
    }

    // Delayed messages are pending in the queue cell when it changes hands: the other side
    // delivers them (celld's queue schema and code on both sides).
    for (const driver of ["node", "wasm"] as const) {
      it(`Queues: messages sent on celld are delivered by cellb, and back (${driver})`, async () => {
        const dir = join(mkdtempSync(join(tmpdir(), "queue-handoff-")), "queue-handoff");
        cpSync(join(ours, "queue-handoff"), dir, { recursive: true });
        let celld = await celldDev(dir);
        await fetch(`${celld.base}/send?body=a-from-celld&delay=3`);
        await stop(celld.p);
        const { runtime } = await loadNodeProject(dir, {
          openSql: driver === "node" ? nodeSqliteOpener() : await wasm(),
          files: new MemFilesApi(),
          storage: celldBucket(sqliteObjectStore(join(dir, ".celld/dev/objects.sqlite3")), {
            node: "cellb-test",
            leaseTtlMs: LEASE_MS,
          }),
        });
        const logW = async () => {
          for (let i = 0; i < 60; i++) {
            const text = await (await runtime.fetch(new Request("http://w/"))).text();
            if (!text.includes("owned by another")) return JSON.parse(text);
            await new Promise((r) => setTimeout(r, 500));
          }
        };
        let got: any;
        for (let i = 0; i < 40; i++) {
          got = await logW();
          if (got.length) break;
          await new Promise((r) => setTimeout(r, 500));
        }
        expect(got).toEqual([{ body: "a-from-celld", attempts: 1 }]);
        // and the other way: sent on cellb (delayed), delivered by celld
        let sent = "";
        let sentAt = 0;
        for (let i = 0; i < 40 && !sent.includes("sent"); i++) {
          sentAt = Date.now();
          sent = await (
            await runtime.fetch(new Request("http://w/send?body=b-from-cellb&delay=4"))
          ).text();
        }
        await runtime.close();
        // b is due before celld starts: celld waking a message cellb left NOT yet due
        // is the intermittent case of the handoff test below, not what this test is about.
        // Its 4 s delay runs from the send, so wait from then (with a margin), not from the close:
        // a fast close used to start celld before b was due.
        await new Promise((r) => setTimeout(r, Math.max(0, sentAt + 4_000 + 1_000 - Date.now())));
        celld = await celldDev(dir);
        try {
          let log: any;
          for (let i = 0; i < 40; i++) {
            log = await (await fetch(`${celld.base}/`)).json();
            if (log.length === 2) break;
            await new Promise((r) => setTimeout(r, 500));
          }
          expect(log).toEqual([
            { body: "a-from-celld", attempts: 1 },
            { body: "b-from-cellb", attempts: 1 },
          ]);
        } finally {
          await stop(celld.p);
        }
      }, 150_000);
    }

    // A Workflow instance sleeping when its cell changes hands: the other side finishes it
    // from celld's records (finished steps are not run again: their counter stays 0 there).
    for (const driver of ["node", "wasm"] as const) {
      it(`Workflows: an instance started on celld finishes on cellb, and back (${driver})`, async () => {
        const dir = join(mkdtempSync(join(tmpdir(), "wf-handoff-")), "workflow-api");
        cpSync(join(ours, "workflow-api"), dir, { recursive: true });
        let celld = await celldDev(dir);
        expect(await (await fetch(`${celld.base}/create?id=s1&kind=steps`)).json()).toEqual({
          id: "s1",
        });
        await new Promise((r) => setTimeout(r, 300)); // step "a" done, sleeping 2 s
        await stop(celld.p);
        const { runtime } = await loadNodeProject(dir, {
          openSql: driver === "node" ? nodeSqliteOpener() : await wasm(),
          files: new MemFilesApi(),
          storage: celldBucket(sqliteObjectStore(join(dir, ".celld/dev/objects.sqlite3")), {
            node: "cellb-test",
            leaseTtlMs: LEASE_MS,
          }),
        });
        const status = async (id: string) => {
          for (let i = 0; i < 60; i++) {
            const text = await (
              await runtime.fetch(new Request(`http://w/status?id=${id}`))
            ).text();
            if (!text.includes("owned by another")) return JSON.parse(text);
            await new Promise((r) => setTimeout(r, 500));
          }
        };
        let st: any;
        for (let i = 0; i < 40; i++) {
          st = await status("s1");
          if (st.status === "complete") break;
          await new Promise((r) => setTimeout(r, 500));
        }
        expect(st).toMatchObject({ status: "complete", output: { a: 1, b: 2, stepARuns: 0 } });
        // the other way: started here, finished by celld
        let created = "";
        for (let i = 0; i < 40 && !created.includes("s2"); i++)
          created = await (
            await runtime.fetch(new Request("http://w/create?id=s2&kind=steps"))
          ).text();
        await new Promise((r) => setTimeout(r, 300));
        await runtime.close();
        celld = await celldDev(dir);
        try {
          let st2: any;
          for (let i = 0; i < 40; i++) {
            st2 = await (await fetch(`${celld.base}/status?id=s2`)).json();
            if (st2.status === "complete") break;
            await new Promise((r) => setTimeout(r, 500));
          }
          expect(st2).toMatchObject({ status: "complete", output: { a: 1, b: 2, stepARuns: 0 } });
        } finally {
          await stop(celld.p);
        }
      }, 150_000);
    }

    // A queue is a cell (celld's own queue code on both sides): pending messages travel with it.
    const handoff = async (direction: "celld→cellb" | "cellb→celld") => {
      const dir = join(mkdtempSync(join(tmpdir(), "queue-handoff-")), "queue-handoff");
      cpSync(join(ours, "queue-handoff"), dir, { recursive: true });
      let celld = await celldDev(dir);
      const store = () => sqliteObjectStore(join(dir, ".celld/dev/objects.sqlite3"));
      const cellb = async () => {
        const { runtime } = await loadNodeProject(dir, {
          openSql: nodeSqliteOpener(),
          files: new MemFilesApi(),
          storage: celldBucket(store(), { node: `cellb-${Date.now()}`, leaseTtlMs: LEASE_MS }),
        });
        const call = async (path: string) => {
          for (let i = 0; i < 60; i++) {
            const text = await (await runtime.fetch(new Request(`http://w${path}`))).text();
            if (!text.includes("owned by another")) return JSON.parse(text);
            await new Promise((r) => setTimeout(r, 500));
          }
          throw new Error("never owned");
        };
        return {
          call,
          close: async () => {
            await runtime.close();
          },
        };
      };
      if (direction === "celld→cellb") {
        await fetch(`${celld.base}/send?body=now`);
        await fetch(`${celld.base}/send?body=later&delay=8`); // pending at hand-over
        await new Promise((r) => setTimeout(r, 2_500));
        expect(await (await fetch(`${celld.base}/`)).json()).toEqual([
          { body: "now", attempts: 1 },
        ]);
        await stop(celld.p);
        const w = await cellb();
        try {
          let got: unknown[] = [];
          for (let i = 0; i < 40 && got.length < 2; i++) {
            await new Promise((r) => setTimeout(r, 500));
            got = await w.call("/");
          }
          expect(got).toEqual([
            { body: "later", attempts: 1 },
            { body: "now", attempts: 1 },
          ]);
        } finally {
          await w.close();
        }
      } else {
        await stop(celld.p); // deployed; the queue cell does not exist yet
        const w = await cellb();
        await w.call("/send?body=now");
        await w.call("/send?body=later&delay=8");
        await new Promise((r) => setTimeout(r, 2_500));
        expect(await w.call("/")).toEqual([{ body: "now", attempts: 1 }]);
        await w.close();
        celld = await celldDev(dir);
        try {
          // celld wakes cells from its wake index by minute (wake/entries/<UTC minute>/…): a
          // message due in a later minute than celld started in is woken at its next scan, up
          // to a minute on. So up to 80 s here; within one minute it is a few seconds.
          let got: unknown[] = [];
          for (let i = 0; i < 160 && got.length < 2; i++) {
            await new Promise((r) => setTimeout(r, 500));
            got = await (await fetch(`${celld.base}/`)).json();
          }
          expect(
            got,
            celld
              .log()
              .split("\n")
              .filter((l) => /queue|restore|wake/i.test(l))
              .slice(-10)
              .join("\n"),
          ).toEqual([
            { body: "later", attempts: 1 },
            { body: "now", attempts: 1 },
          ]);
        } finally {
          await stop(celld.p);
        }
      }
    };
    it(
      "Queues: a delayed message sent on celld is delivered by cellb",
      () => handoff("celld→cellb"),
      120_000,
    );
    it(
      "Queues: a delayed message sent on cellb is delivered by celld",
      () => handoff("cellb→celld"),
      150_000, // celld may take up to a minute to wake the queue (above)
    );

    // A workflow instance is a cell (celld's own workflow code on both sides): a sleeping or
    // waiting instance resumes on the other runtime, with its finished steps memoized.
    const flow = async (direction: "celld→cellb" | "cellb→celld") => {
      const dir = join(mkdtempSync(join(tmpdir(), "workflow-handoff-")), "workflow-api");
      cpSync(join(ours, "workflow-api"), dir, { recursive: true });
      let celld = await celldDev(dir);
      const cellb = async () => {
        const { runtime } = await loadNodeProject(dir, {
          openSql: nodeSqliteOpener(),
          files: new MemFilesApi(),
          storage: celldBucket(sqliteObjectStore(join(dir, ".celld/dev/objects.sqlite3")), {
            node: `cellb-${Date.now()}`,
            leaseTtlMs: LEASE_MS,
          }),
        });
        const call = async (path: string) => {
          for (let i = 0; i < 60; i++) {
            const text = await (await runtime.fetch(new Request(`http://w${path}`))).text();
            if (!text.includes("owned by another")) return JSON.parse(text);
            await new Promise((r) => setTimeout(r, 500));
          }
          throw new Error("never owned");
        };
        return {
          call,
          close: () => runtime.close(),
        };
      };
      const celldCall = async (path: string) => (await fetch(`${celld.base}${path}`)).json();
      const settle = async (call: (p: string) => Promise<any>, id: string) => {
        let s: any;
        for (let i = 0; i < 40; i++) {
          s = await call(`/status?id=${id}`);
          if (s.status === "complete" || s.status === "errored") break;
          await new Promise((r) => setTimeout(r, 500));
        }
        return s;
      };
      if (direction === "celld→cellb") {
        await celldCall("/create?id=s1&kind=steps"); // step a runs, then a 2 s sleep
        await celldCall("/create?id=e1&kind=event"); // waits for an event
        await new Promise((r) => setTimeout(r, 600));
        expect((await celldCall("/status?id=s1")).status).toBe("waiting");
        await stop(celld.p);
        const w = await cellb();
        try {
          // The sleep ends on cellb; step a is NOT run again (memoized in celld's records:
          // this process's run counter stays 0).
          expect(await settle(w.call, "s1")).toEqual(
            expect.objectContaining({ status: "complete", output: { a: 1, b: 2, stepARuns: 0 } }),
          );
          await w.call("/event?id=e1");
          expect(await settle(w.call, "e1")).toEqual(
            expect.objectContaining({
              status: "complete",
              output: { approved: { by: "ada" }, type: "approve" },
            }),
          );
        } finally {
          await w.close();
        }
      } else {
        await stop(celld.p);
        const w = await cellb();
        await w.call("/create?id=s2&kind=steps");
        await w.call("/create?id=e2&kind=event");
        await new Promise((r) => setTimeout(r, 600));
        expect((await w.call("/status?id=s2")).status).toBe("waiting");
        await w.close();
        celld = await celldDev(dir);
        try {
          expect(await settle(celldCall, "s2")).toEqual(
            expect.objectContaining({ status: "complete", output: { a: 1, b: 2, stepARuns: 0 } }),
          );
          await celldCall("/event?id=e2");
          expect(await settle(celldCall, "e2")).toEqual(
            expect.objectContaining({
              status: "complete",
              output: { approved: { by: "ada" }, type: "approve" },
            }),
          );
        } finally {
          await stop(celld.p);
        }
      }
    };
    it(
      "Workflows: a sleeping and a waiting instance from celld complete in cellb",
      () => flow("celld→cellb"),
      120_000,
    );
    it(
      "Workflows: a sleeping and a waiting instance from cellb complete in celld",
      () => flow("cellb→celld"),
      120_000,
    );

    // One instance, three runtimes: each step reports the runtime that ran it, so a step run
    // again after a hand-over would show the wrong one.
    for (const driver of ["node", "wasm"] as const) {
      it(`Workflows: one instance runs celld → cellb → celld (${driver})`, async () => {
        const dir = join(mkdtempSync(join(tmpdir(), "wf-relay-")), "workflow-api");
        cpSync(join(ours, "workflow-api"), dir, { recursive: true });
        let celld = await celldDev(dir);
        await fetch(`${celld.base}/create?id=r1&kind=relay`); // step a, then a 2 s sleep
        await new Promise((r) => setTimeout(r, 300));
        await stop(celld.p);
        const { runtime } = await loadNodeProject(dir, {
          openSql: driver === "node" ? nodeSqliteOpener() : await wasm(),
          files: new MemFilesApi(),
          storage: celldBucket(sqliteObjectStore(join(dir, ".celld/dev/objects.sqlite3")), {
            node: "cellb-test",
            leaseTtlMs: LEASE_MS,
          }),
        });
        let st: any;
        for (let i = 0; i < 60; i++) {
          const text = await (await runtime.fetch(new Request("http://w/status?id=r1"))).text();
          if (!text.includes("owned by another")) {
            st = JSON.parse(text);
            break;
          }
          await new Promise((r) => setTimeout(r, 500));
        }
        expect(st.status).toBe("waiting");
        // The sleep ends here (at most 2 s after the create): step b runs, then the event wait.
        await new Promise((r) => setTimeout(r, 3_000));
        await runtime.close();
        celld = await celldDev(dir);
        try {
          await fetch(`${celld.base}/event?id=r1`);
          let got: any;
          for (let i = 0; i < 40; i++) {
            got = await (await fetch(`${celld.base}/status?id=r1`)).json();
            if (got.status === "complete" || got.status === "errored") break;
            await new Promise((r) => setTimeout(r, 500));
          }
          expect(got).toMatchObject({
            status: "complete",
            output: {
              a: "Cloudflare-Workers",
              b: expect.stringMatching(/^Node\.js/),
              c: "Cloudflare-Workers",
            },
          });
        } finally {
          await stop(celld.p);
        }
      }, 120_000);
    }

    for (const driver of ["node", "wasm", "node-wal"] as const) {
      const note = (body: string, who: string) => ({
        body,
        size: body.length,
        httpMetadata: {
          contentType: "text/x-note",
          contentLanguage: "fr",
          cacheExpiry: "2030-01-01T00:00:00.000Z",
        },
        customMetadata: { Who: who, note: "déjà vu ✓" },
        md5: expect.stringMatching(/^[0-9a-f]{32}$/),
        range: body.slice(1, 4),
      });
      // A multipart object (completed: celld keeps an open upload in the memory of its node).
      // It has no MD5 checksum, on celld as on Cloudflare.
      const multipart = (key: string, who: string) => ({
        size: 5 * 1024 * 1024 + key.length,
        tail: key,
        httpMetadata: { contentType: "text/x-big" },
        customMetadata: { Who: who },
        md5: null,
      });
      it(
        `R2: objects with their metadata move across runtimes (${driver})`,
        () =>
          roundTrip(join(ours, "r2-handoff"), driver, {
            celld1: [
              ["/put?key=a/one&body=written-by-celld&who=celld", { put: "a/one" }],
              ["/mp?key=m/one&who=celld", { mp: "m/one" }],
            ],
            cellb: [
              ["/get?key=a/one", note("written-by-celld", "celld")],
              ["/mp-get?key=m/one", multipart("m/one", "celld")],
              ["/put?key=b/two&body=written-by-cellb&who=cellb", { put: "b/two" }],
              ["/mp?key=m/two&who=cellb", { mp: "m/two" }],
              ["/list", ["a/one", "b/two", "m/one", "m/two"]],
            ],
            celld2: [
              ["/get?key=b/two", note("written-by-cellb", "cellb")],
              ["/mp-get?key=m/two", multipart("m/two", "cellb")],
              ["/list", ["a/one", "b/two", "m/one", "m/two"]],
            ],
          }),
        120_000,
      );
    }
  },
);
