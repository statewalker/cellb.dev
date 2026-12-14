// A Worker Loader keeps isolates started ahead (statewalker/cellb.dev#460): a new loaded Worker
// takes one instead of waiting for one to boot (a Node worker thread importing the isolate entry,
// about 50 ms), and others start behind it; `close()` ends the spares too. Loads one after another
// (an engine loading its Workers) keep more spares booting, up to `maxSpares`
// (statewalker/cellb.dev#463): with one spare, every other load of a burst waited for its boot.
import { describe, expect, it } from "vitest";
import { isolatedModuleLoader } from "../src/isolate/host.js";
import { serveIsolate } from "../src/isolate/isolate.js";
import type { PortLike } from "../src/isolate/protocol.js";

/** Isolates served in this realm over message channels; each records when it ended. */
function isolates() {
  const spawned: { ended: boolean }[] = [];
  const spawn = () => {
    const { port1, port2 } = new MessageChannel();
    const n = spawned.length;
    serveIsolate(port2 as unknown as PortLike, async () => ({
      default: { fetch: () => new Response(`isolate ${n}`) },
    }));
    const record = { ended: false };
    spawned.push(record);
    return {
      port: port1 as unknown as PortLike,
      terminate: () => {
        record.ended = true;
        port1.close();
        port2.close();
      },
    };
  };
  return { spawned, spawn };
}

const code = { compatibilityDate: "2026-01-01", mainModule: "m.js", modules: { "m.js": "" } };

const answer = async (module: Record<string, unknown>) => {
  const fetch = (module.default as { fetch(r: Request): Promise<Response> }).fetch;
  return (await fetch(new Request("http://x/"))).text();
};

describe("P10m a Worker Loader's spare isolate", () => {
  it("are started behind each load, taken by the next, and ended by close()", async () => {
    const { spawned, spawn } = isolates();
    const load = isolatedModuleLoader({ spawn, prepare: async () => ({ source: "" }) });
    // biome-ignore lint/suspicious/noExplicitAny: a WorkerCode is all the loader reads
    const first = await load("a", code as any);
    expect(await answer(first)).toBe("isolate 0");
    expect(spawned).toHaveLength(3); // the one loaded, and two spares
    // biome-ignore lint/suspicious/noExplicitAny: as above
    const second = await load("b", code as any);
    expect(await answer(second)).toBe("isolate 1"); // the oldest spare, started before this load
    expect(spawned).toHaveLength(5); // the second load of a burst: three spares
    expect(spawned.every((s) => !s.ended)).toBe(true);
    await load.close();
    expect(spawned.every((s) => s.ended)).toBe(true);
  });

  it("keep at most maxSpares started through a burst of loads, and end once it is over", async () => {
    const { spawned, spawn } = isolates();
    const load = isolatedModuleLoader({
      spawn,
      prepare: async () => ({ source: "" }),
      spareIdleMs: 30,
      maxSpares: 3,
    });
    const live = () => spawned.filter((s) => !s.ended).length;
    for (let i = 0; i < 6; i++) {
      // biome-ignore lint/suspicious/noExplicitAny: as above
      await load(`w${i}`, code as any);
      expect(live() - (i + 1)).toBeLessThanOrEqual(3); // the loaded ones, and at most 3 spares
    }
    expect(live() - 6).toBe(3);
    await new Promise((r) => setTimeout(r, 120));
    expect(live()).toBe(6); // the spares ended; the loaded Workers stay
    // A load after a quiet time starts a new burst: back to two spares behind it.
    // biome-ignore lint/suspicious/noExplicitAny: as above
    await load("late", code as any);
    expect(live() - 7).toBe(2);
    await load.close();
    expect(live()).toBe(0);
  });

  it("end when nothing took them within their idle time", async () => {
    const { spawned, spawn } = isolates();
    const load = isolatedModuleLoader({
      spawn,
      prepare: async () => ({ source: "" }),
      spareIdleMs: 20,
    });
    // biome-ignore lint/suspicious/noExplicitAny: as above
    await load("a", code as any);
    expect(spawned.map((s) => s.ended)).toEqual([false, false, false]);
    await new Promise((r) => setTimeout(r, 80));
    expect(spawned.map((s) => s.ended)).toEqual([false, true, true]); // the loaded one stays
    // biome-ignore lint/suspicious/noExplicitAny: as above
    expect(await answer(await load("b", code as any))).toBe("isolate 3"); // a fresh one
    await load.close();
  });

  it("warm() starts two before any load, once ready() has settled; the first load takes one", async () => {
    const { spawned, spawn } = isolates();
    let settle = () => {};
    const ready = new Promise<void>((r) => {
      settle = r;
    });
    const load = isolatedModuleLoader({
      spawn,
      ready: () => ready,
      prepare: async () => ({ source: "" }),
    });
    load.warm();
    await new Promise((r) => setTimeout(r, 10));
    expect(spawned).toHaveLength(0); // not before ready()
    settle();
    await new Promise((r) => setTimeout(r, 10));
    expect(spawned).toHaveLength(2);
    load.warm(); // started already: no more
    await new Promise((r) => setTimeout(r, 10));
    expect(spawned).toHaveLength(2);
    // biome-ignore lint/suspicious/noExplicitAny: as above
    expect(await answer(await load("a", code as any))).toBe("isolate 0");
    await load.close();
    expect(spawned.every((s) => s.ended)).toBe(true);
  });

  it("warm() after close() starts none", async () => {
    const { spawned, spawn } = isolates();
    const load = isolatedModuleLoader({ spawn, prepare: async () => ({ source: "" }) });
    await load.close();
    load.warm();
    await new Promise((r) => setTimeout(r, 10));
    expect(spawned).toHaveLength(0);
  });

  it("starts none before the first load, nor on close()", async () => {
    const { spawned, spawn } = isolates();
    const load = isolatedModuleLoader({ spawn, prepare: async () => ({ source: "" }) });
    await load.close();
    expect(spawned).toHaveLength(0);
  });
});
