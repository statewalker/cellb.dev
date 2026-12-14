// A Worker Loader keeps one isolate started ahead (statewalker/cellb.dev#460): a new loaded Worker
// takes it instead of waiting for one to boot (a Node worker thread importing the isolate entry,
// about 50 ms), and another starts behind it; `close()` ends the spare too.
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
  it("is started behind each load, taken by the next, and ended by close()", async () => {
    const { spawned, spawn } = isolates();
    const load = isolatedModuleLoader({ spawn, prepare: async () => ({ source: "" }) });
    // biome-ignore lint/suspicious/noExplicitAny: a WorkerCode is all the loader reads
    const first = await load("a", code as any);
    expect(await answer(first)).toBe("isolate 0");
    expect(spawned).toHaveLength(2); // the one loaded, and a spare
    // biome-ignore lint/suspicious/noExplicitAny: as above
    const second = await load("b", code as any);
    expect(await answer(second)).toBe("isolate 1"); // the spare, started before this load
    expect(spawned).toHaveLength(3);
    expect(spawned.map((s) => s.ended)).toEqual([false, false, false]);
    await load.close();
    expect(spawned.map((s) => s.ended)).toEqual([true, true, true]);
  });

  it("ends a spare nothing took within its idle time", async () => {
    const { spawned, spawn } = isolates();
    const load = isolatedModuleLoader({
      spawn,
      prepare: async () => ({ source: "" }),
      spareIdleMs: 20,
    });
    // biome-ignore lint/suspicious/noExplicitAny: as above
    await load("a", code as any);
    expect(spawned.map((s) => s.ended)).toEqual([false, false]);
    await new Promise((r) => setTimeout(r, 80));
    expect(spawned.map((s) => s.ended)).toEqual([false, true]); // the loaded one stays
    // biome-ignore lint/suspicious/noExplicitAny: as above
    expect(await answer(await load("b", code as any))).toBe("isolate 2"); // a fresh one
    await load.close();
  });

  it("warm() starts one before any load, once ready() has settled; the first load takes it", async () => {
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
    expect(spawned).toHaveLength(1);
    load.warm(); // one spare at most
    await new Promise((r) => setTimeout(r, 10));
    expect(spawned).toHaveLength(1);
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
