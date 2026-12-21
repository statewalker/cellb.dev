import { afterEach, describe, expect, it, vi } from "vitest";

// cellb in a browser without AsyncContext (Chromium): no AsyncLocalStorage either. What runs
// synchronously inside a section's callback, or an event's handler, is still known, which is
// what wd-actor-block-concurrency-timer and wd-sql's testCursorCloseInOtherDurableObject need.
async function withoutAsyncContext() {
  const proc = process as { getBuiltinModule?: (id: string) => unknown };
  const original = proc.getBuiltinModule;
  vi.spyOn(proc, "getBuiltinModule").mockImplementation((id: string) =>
    id === "node:async_hooks" ? undefined : original?.call(process, id),
  );
  vi.resetModules();
  const ac = await import("../src/core/async-context.js");
  expect(ac.asyncSlot("probe")).toBeUndefined();
  return await import("../src/core/critical-sections.js");
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("critical sections without async context", () => {
  it("holds a timer set outside a section until it ends, and fires the section's own", async () => {
    const { CriticalSections } = await withoutAsyncContext();
    const sections = new CriticalSections({} as never);
    const events: string[] = [];
    // Set in the event before the section opened: outside it.
    const outer = sections.gate(() => events.push("outer"));
    setTimeout(outer, 10);
    await sections.run(async () => {
      // Set in the section's callback, synchronously: the section's own.
      await new Promise<void>((resolve) => setTimeout(sections.gate(resolve), 50));
      events.push("critical section");
    });
    await tick(5);
    expect(events).toEqual(["critical section", "outer"]);
  });

  it("runs a section started after an await in its parent at once (no deadlock)", async () => {
    const { CriticalSections } = await withoutAsyncContext();
    const sections = new CriticalSections({} as never);
    const r = await sections.run(async () => {
      await tick(1);
      return await sections.run(async () => "nested");
    });
    expect(r).toBe("nested");
  });
});

describe("syncSlot", () => {
  it("is set for the synchronous part of run() only, and shared by name", async () => {
    const { syncSlot } = await import("../src/core/async-context.js");
    const a = syncSlot("p274-test");
    const b = syncSlot("p274-test");
    let afterAwait: unknown = "unset";
    const p = a.run("v", async () => {
      expect(b.get()).toBe("v");
      await tick(1);
      afterAwait = a.get();
    });
    expect(a.get()).toBeUndefined();
    await p;
    expect(afterAwait).toBeUndefined();
  });
});

describe("scheduler in browser bundles and sites", () => {
  it("gates scheduler.wait() through the realm's gated timer callback", async () => {
    const { SCHEDULER_EXPRESSION } = await import("../src/project/scheduler.js");
    const g = globalThis as Record<string, unknown>;
    const gated: unknown[] = [];
    g.__cellsGatedTimer = (cb: () => void) => {
      gated.push(cb);
      return cb;
    };
    try {
      const scheduler = new Function(`return ${SCHEDULER_EXPRESSION};`)();
      await scheduler.wait(1);
      expect(gated).toHaveLength(1);
    } finally {
      delete g.__cellsGatedTimer;
    }
    // Without one (a realm with no Durable Objects): a plain timer.
    await new Function(`return ${SCHEDULER_EXPRESSION};`)().wait(1);
  });
});
