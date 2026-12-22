import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";

// workerd's spec_compliant_dispatch_exceptions (statewalker/cellb.dev#274). On Node, Node's
// EventTarget rethrew an exception of a listener of Worker code as an uncaught exception of the
// host process, which ends it unless the host handles `uncaughtException`. As on workerd, it is
// the Worker's now: with the flag it is reported (the Worker's global `error` event, then one
// "Uncaught" line on stderr) and the other listeners still run; without it, it ends the dispatch
// and propagates (out of dispatchEvent(), abort()…). conformance/projects/dispatch-exceptions*
// compare the details with `workerd serve`.

/** The process's `uncaughtException`s while `fn` runs (its own listeners are put back after). */
async function uncaughtDuring<T>(fn: () => Promise<T>): Promise<{ value: T; uncaught: unknown[] }> {
  const saved = process.rawListeners("uncaughtException");
  process.removeAllListeners("uncaughtException");
  const uncaught: unknown[] = [];
  const record = (e: unknown) => uncaught.push(e);
  process.on("uncaughtException", record);
  try {
    const value = await fn();
    // Node rethrows a listener's exception on the next tick.
    await new Promise((r) => setTimeout(r, 50));
    return { value, uncaught };
  } finally {
    process.off("uncaughtException", record);
    for (const l of saved) process.on("uncaughtException", l as (e: Error) => void);
  }
}

/** Every kind of event target Worker code reaches, each with a listener that throws. */
const WORKER = `
let reported = [];
addEventListener("error", (e) => reported.push(e.message));
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
const attempt = (fn) => { try { fn(); return "returned"; } catch (e) { return "threw " + e.message; } };
export default {
  async fetch() {
    reported = [];
    const calls = [];
    const throwing = (name) => () => { calls.push(name); throw new Error(name); };
    const target = new EventTarget();
    target.addEventListener("x", throwing("target"));
    target.addEventListener("x", () => calls.push("target, next"));
    const dispatched = attempt(() => target.dispatchEvent(new Event("x")));
    const controller = new AbortController();
    controller.signal.addEventListener("abort", throwing("abort"));
    const aborted = attempt(() => controller.abort());
    AbortSignal.timeout(1).addEventListener("abort", throwing("timeout"));
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    client.accept();
    server.addEventListener("message", throwing("message"));
    client.send("hi");
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = throwing("port");
    port2.postMessage("hi");
    await settle(50);
    port1.close();
    // The asynchronous ones come in no fixed order.
    return Response.json({ calls: calls.sort(), dispatched, aborted, reported: reported.sort() });
  },
};`;

function project(date: string): string {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-exceptions-"));
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({ name: "listeners", main: "index.js", compatibility_date: date }),
  );
  writeFileSync(join(dir, "index.js"), WORKER);
  return dir;
}

afterEach(() => vi.restoreAllMocks());

describe("P274 a listener's exception is the Worker's, not the host process's", () => {
  it("with spec_compliant_dispatch_exceptions (a new project): reported, the rest still runs", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { runtime } = await loadNodeProject(project("2026-12-17"), {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
    });
    try {
      const { value, uncaught } = await uncaughtDuring(async () =>
        (await runtime.fetch(new Request("http://t/"))).json(),
      );
      expect(uncaught).toEqual([]);
      expect(value).toEqual({
        calls: ["abort", "message", "port", "target", "target, next", "timeout"],
        dispatched: "returned",
        aborted: "returned",
        reported: ["abort", "message", "port", "target", "timeout"].map(
          (name) => `Uncaught Error: ${name}`,
        ),
      });
      // workerd logs each one (its inspector's console): here the host's stderr, as an uncaught
      // exception of a request.
      const lines = stderr.mock.calls.map(([s]) => String(s));
      for (const name of ["target", "abort", "timeout", "message", "port"])
        expect(lines.some((l) => l.startsWith(`[cellb] listeners: Uncaught Error: ${name}`))).toBe(
          true,
        );
    } finally {
      await runtime.close();
    }
  }, 30_000);

  it("without it (before 2026-09-15): the first exception ends the dispatch and propagates", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { runtime } = await loadNodeProject(project("2026-09-14"), {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
    });
    try {
      const { value, uncaught } = await uncaughtDuring(async () =>
        (await runtime.fetch(new Request("http://t/"))).json(),
      );
      expect(uncaught).toEqual([]);
      expect(value).toEqual({
        // workerd's MessagePort dispatches the exception as a second message.
        calls: ["abort", "message", "port", "port", "target", "timeout"],
        dispatched: "threw target",
        aborted: "threw abort",
        reported: [],
      });
    } finally {
      await runtime.close();
    }
  }, 30_000);

  it("workerd's event classes: host targets are their instances, a subclass keeps its own", async () => {
    const { workerDispatch, workerEventGlobals } = await import(
      "../src/core/dispatch-exceptions.js"
    );
    const d = workerDispatch({ log: () => {} });
    const g = workerEventGlobals(() => d);
    class Mine extends g.EventTarget {}
    const mine = new Mine();
    const construct = (C: unknown) => {
      try {
        new (C as new () => unknown)();
        return "constructed";
      } catch (e) {
        return String(e);
      }
    };
    expect({
      hostTarget: new globalThis.EventTarget() instanceof g.EventTarget,
      mine: mine instanceof Mine && mine instanceof g.EventTarget,
      notMine: new g.EventTarget() instanceof Mine,
      signal: new globalThis.AbortController().signal instanceof g.AbortSignal,
      controller: new globalThis.AbortController() instanceof g.AbortController,
      timeout: g.AbortSignal.timeout(10) instanceof g.AbortSignal,
      signalConstructor: construct(g.AbortSignal),
    }).toEqual({
      hostTarget: true,
      mine: true,
      notMine: false,
      signal: true,
      controller: true,
      timeout: true,
      signalConstructor: "TypeError: Illegal constructor",
    });
  });

  it("a request's signal: one Worker code made, and the one of the request it is handling", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const dir = project("2026-12-17");
    // The runtime's close() aborts the signals of the requests in flight.
    writeFileSync(
      join(dir, "index.js"),
      `let reported = [];
addEventListener("error", (e) => reported.push(e.message));
export default {
  async fetch(request) {
    const calls = [];
    const throwing = (name) => () => { calls.push(name); throw new Error(name); };
    const controller = new AbortController();
    const made = new Request("http://x/", { signal: controller.signal });
    made.signal.addEventListener("abort", throwing("made"));
    controller.abort();
    await new Promise((resolve) => {
      request.signal.addEventListener("abort", resolve);
      request.signal.addEventListener("abort", throwing("incoming"));
    });
    return Response.json({ calls, reported });
  },
};`,
    );
    const { runtime } = await loadNodeProject(dir, {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
    });
    let closed: Promise<void> | undefined;
    try {
      const { value, uncaught } = await uncaughtDuring(async () => {
        const answer = runtime.fetch(new Request("http://t/"));
        await new Promise((r) => setTimeout(r, 100));
        closed = runtime.close();
        return (await answer).json();
      });
      expect(uncaught).toEqual([]);
      expect(value).toEqual({
        calls: ["made", "incoming"],
        reported: ["Uncaught Error: made", "Uncaught Error: incoming"],
      });
    } finally {
      await (closed ?? runtime.close());
    }
  }, 30_000);
});

// A timer or microtask callback that throws (statewalker/cellb.dev#594). workerd runs a timer's in
// IoContext::run, which logs the exception as uncaught and goes on (an interval is rescheduled),
// and reports a queueMicrotask() callback's at the global; CellB passed both to the host, and Node
// made them uncaught exceptions of the host process, which ends a host that handles none.
const TIMERS = `
import { DurableObject } from "cloudflare:workers";
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
export class Timers extends DurableObject {
  async run() {
    setTimeout(() => { throw new Error("object timer"); }, 0);
    await settle(30);
    return "object answered";
  }
}
export default {
  async fetch(request, env) {
    setTimeout(() => { throw new Error("timer"); }, 0);
    queueMicrotask(() => { throw new Error("microtask"); });
    let ticks = 0;
    const interval = setInterval(() => { ticks++; throw new Error("interval"); }, 5);
    await settle(60);
    clearInterval(interval);
    const object = await env.TIMERS.getByName("a").run();
    return Response.json({ answered: true, intervalKeptTicking: ticks > 1, object });
  },
};`;

describe("P274 a timer or microtask callback's exception is the Worker's, not the host process's (#594)", () => {
  it("is logged as uncaught; the request answers, an interval goes on, in an object too", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const dir = mkdtempSync(join(tmpdir(), "timer-exceptions-"));
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "timers",
        main: "index.js",
        compatibility_date: "2026-12-17",
        durable_objects: { bindings: [{ name: "TIMERS", class_name: "Timers" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["Timers"] }],
      }),
    );
    writeFileSync(join(dir, "index.js"), TIMERS);
    const { runtime } = await loadNodeProject(dir, {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
    });
    try {
      const { value, uncaught } = await uncaughtDuring(async () =>
        (await runtime.fetch(new Request("http://t/"))).json(),
      );
      expect(uncaught).toEqual([]);
      expect(value).toEqual({
        answered: true,
        intervalKeptTicking: true,
        object: "object answered",
      });
      const lines = stderr.mock.calls.map(([s]) => String(s));
      for (const name of ["timer", "interval", "object timer", "microtask"])
        expect(lines.some((l) => l.includes(`: Uncaught Error: ${name}\n`))).toBe(true);
    } finally {
      await runtime.close();
    }
  }, 30_000);
});

// nodejs_compat's own timers (statewalker/cellb.dev#594): on a Node host they were Node's own, so
// a callback's exception became an uncaught exception of the host process. workerd runs
// `setImmediate` and node:timers' timers as its timers (logged as the Worker's uncaught exception)
// and `process.nextTick` as a queueMicrotask() (reported at the global, then logged), however the
// code reaches them: the globals, `globalThis`, node:timers and node:process imported or required.
const NODE_TIMERS = `
import timers from "node:timers";
import nodeProcess from "node:process";
import { lateTimers } from "./late.cjs";
let reported = [];
addEventListener("error", (e) => reported.push(e.message));
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
export default {
  async fetch() {
    reported = [];
    setImmediate(() => { throw new Error("immediate"); });
    globalThis.setImmediate(() => { throw new Error("globalThis immediate"); });
    globalThis.setTimeout(() => { throw new Error("globalThis timeout"); }, 0);
    timers.setTimeout(() => { throw new Error("node:timers timeout"); }, 0);
    timers.setImmediate(() => { throw new Error("node:timers immediate"); });
    let ticks = 0;
    const interval = timers.setInterval(() => { ticks++; throw new Error("node:timers interval"); }, 5);
    lateTimers();
    process.nextTick(() => { throw new Error("nextTick"); });
    nodeProcess.nextTick(() => { throw new Error("node:process nextTick"); });
    await settle(60);
    timers.clearInterval(interval);
    return Response.json({ answered: true, intervalKeptTicking: ticks > 1, reported });
  },
};`;
// A CommonJS dependency's require() of the same modules.
const LATE_CJS = `
const timers = require("timers");
const process = require("process");
exports.lateTimers = () => {
  timers.setTimeout(() => { throw new Error("required timeout"); }, 0);
  process.nextTick(() => { throw new Error("required nextTick"); });
};`;

describe("P274 a callback of nodejs_compat's timers is the Worker's, not the host process's (#594)", () => {
  it("setImmediate and node:timers' are logged, process.nextTick's reported", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const dir = mkdtempSync(join(tmpdir(), "node-timer-exceptions-"));
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "node-timers",
        main: "index.js",
        compatibility_date: "2026-12-17",
        compatibility_flags: ["nodejs_compat"],
      }),
    );
    writeFileSync(join(dir, "index.js"), NODE_TIMERS);
    writeFileSync(join(dir, "late.cjs"), LATE_CJS);
    const { runtime } = await loadNodeProject(dir, {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
    });
    try {
      const { value, uncaught } = await uncaughtDuring(async () =>
        (await runtime.fetch(new Request("http://t/"))).json(),
      );
      expect(uncaught).toEqual([]);
      expect(value).toEqual({
        answered: true,
        intervalKeptTicking: true,
        reported: [
          "Uncaught Error: required nextTick",
          "Uncaught Error: nextTick",
          "Uncaught Error: node:process nextTick",
        ],
      });
      const lines = stderr.mock.calls.map(([s]) => String(s));
      for (const name of [
        "immediate",
        "globalThis immediate",
        "globalThis timeout",
        "node:timers timeout",
        "node:timers immediate",
        "node:timers interval",
        "required timeout",
        "required nextTick",
        "nextTick",
        "node:process nextTick",
      ])
        expect(lines.some((l) => l.includes(`: Uncaught Error: ${name}\n`))).toBe(true);
    } finally {
      await runtime.close();
    }
  }, 30_000);
});
