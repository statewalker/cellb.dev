import { afterEach, expect, it, vi } from "vitest";

// In a browser without AsyncContext, CellB knows the current object only while its handler runs
// synchronously. An object that such a handler calls is made there and then: its constructor runs
// as that object, whose own SQL cursors it may read (they were refused as another object's).

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

it("an object made by another one's event reads its own SQL storage in its constructor", async () => {
  const proc = process as { getBuiltinModule?: (id: string) => unknown };
  const original = proc.getBuiltinModule;
  vi.spyOn(proc, "getBuiltinModule").mockImplementation((id: string) =>
    id === "node:async_hooks" ? undefined : original?.call(process, id),
  );
  vi.resetModules();
  const { asyncSlot } = await import("../src/core/async-context.js");
  expect(asyncSlot("probe")).toBeUndefined();
  const { createCellRuntime, DurableObject } = await import("../src/index.js");
  const { nodeSqliteOpener } = await import("../src/node.js");

  type Counts = { getByName(name: string): { count(): Promise<number> } };
  class Inner extends DurableObject {
    #made: number;
    constructor(...args: ConstructorParameters<typeof DurableObject>) {
      super(...args);
      const { sql } = this.ctx.storage;
      sql.exec("CREATE TABLE IF NOT EXISTS made (n INTEGER)");
      sql.exec("INSERT INTO made VALUES (1)");
      this.#made = sql.exec("SELECT count(*) AS n FROM made").toArray()[0]?.n as number;
    }
    count() {
      return this.#made;
    }
  }
  class Outer extends DurableObject {
    // calls the other object before any await: it is made while this handler still runs
    count() {
      return (this.env as { INNER: Counts }).INNER.getByName("a").count();
    }
  }
  const rt = createCellRuntime({
    worker: { Inner, Outer, default: {} },
    durableObjects: { INNER: { className: "Inner" }, OUTER: { className: "Outer" } },
    openSql: nodeSqliteOpener(),
  });
  try {
    expect(await (rt.env.OUTER as Counts).getByName("a").count()).toBe(1);
  } finally {
    await rt.close();
  }
});
