import { afterEach, describe, expect, it, vi } from "vitest";

// cellb in a browser without AsyncContext, and with no async frames in its stacks either (other
// engines than V8): no AsyncLocalStorage. What runs synchronously inside an event's handler or a
// section's callback is still known (the synchronous window), which is what
// wd-actor-block-concurrency-timer and wd-sql's testCursorCloseInOtherDurableObject need.
async function withoutAsyncContext() {
  const proc = process as { getBuiltinModule?: (id: string) => unknown };
  const original = proc.getBuiltinModule;
  vi.spyOn(proc, "getBuiltinModule").mockImplementation((id: string) =>
    id === "node:async_hooks" ? undefined : original?.call(process, id),
  );
  // Stacks without async frames while the module probes them.
  const RealError = Error;
  vi.stubGlobal(
    "Error",
    class extends RealError {
      override get stack() {
        return "";
      }
    },
  );
  vi.resetModules();
  try {
    const ac = await import("../src/core/async-context.js");
    expect(ac.asyncSlot("probe")).toBeUndefined();
    const cs = await import("../src/core/critical-sections.js");
    await tick(5); // the probe settles
    return { ...cs, syncSlot: ac.syncSlot };
  } finally {
    vi.unstubAllGlobals();
  }
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("critical sections without async context", () => {
  it("holds a timer set outside a section until it ends, and fires the section's own", async () => {
    const { CriticalSections, gatedSetTimeout, syncSlot } = await withoutAsyncContext();
    const storage = {};
    const sections = new CriticalSections(storage as never);
    const events: string[] = [];
    // The object's event handler, run synchronously (storage.ts's current object).
    const done = syncSlot("cellb.object").run(storage, () => {
      gatedSetTimeout(() => events.push("outer"), 10);
      return sections.run(async () => {
        await new Promise<void>((resolve) => gatedSetTimeout(resolve, 50));
        events.push("critical section");
      });
    });
    await done;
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

describe("scheduler of a site's modules", () => {
  it("waits through the host's gated setTimeout", async () => {
    const { SCHEDULER_EXPRESSION } = await import("../src/project/scheduler.js");
    const g = globalThis as Record<string, unknown>;
    const gated: unknown[] = [];
    const before = g.__cellsGlobals;
    g.__cellsGlobals = {
      gatedSetTimeout: (cb: () => void, ms: number) => {
        gated.push(cb);
        return setTimeout(cb, ms);
      },
    };
    try {
      await new Function(`return ${SCHEDULER_EXPRESSION};`)().wait(1);
      expect(gated).toHaveLength(1);
    } finally {
      g.__cellsGlobals = before;
    }
    // Without a host (a realm with no Durable Objects): the realm's timer.
    await new Function(`return ${SCHEDULER_EXPRESSION};`)().wait(1);
  });
});
