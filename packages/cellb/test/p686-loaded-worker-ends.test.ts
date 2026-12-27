// A loaded Worker whose thread ends by itself (statewalker/cellb.dev#686): out of memory, or by
// `process.exit()`. Before, Node ended the whole process on the first ("Unhandled 'error' event"),
// and nothing answered the calls in flight to either.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserIsolatedLoader } from "../src/isolate/browser.js";
import { isolatedModuleLoader } from "../src/isolate/host.js";
import { serveIsolate } from "../src/isolate/isolate.js";
import type { PortLike } from "../src/isolate/protocol.js";
import { loadProject } from "../src/node.js";

// A small heap for the worker threads started from here on (this process has its own already):
// Node's default takes gigabytes to fill, and V8 often aborts the process at such a size, whoever
// listens (docs/gaps.md). A flag, not `resourceLimits`: one in NODE_OPTIONS wins over those.
setFlagsFromString("--max-old-space-size=64");

const project = join(import.meta.dirname, "fixtures/loaded-worker-ends");
const running: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const r of running.splice(0)) await r.close();
  vi.restoreAllMocks();
});
async function answer(path: string) {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const loaded = await loadProject(project, {
    data: mkdtempSync(join(tmpdir(), "cellb-ends-")),
  });
  running.push(loaded);
  return (await loaded.fetch(new Request(`http://x${path}`))).json();
}

const WAYS = [
  ["fill", /ended: Worker terminated due to reaching memory limit/],
  ["exit", /ended: its thread exited with code 3/],
] as const;

describe.each(WAYS)("P686 a loaded Worker's thread ends by itself (%s)", (how, why) => {
  it("its calls in flight reject, the next get() loads it again, and other Workers go on", async () => {
    expect(await answer(`/?how=${how}`)).toEqual({
      ended: expect.stringMatching(why),
      inFlight: expect.stringMatching(why),
      pings: [1, 2, 1], // a fresh isolate counts from the start
      other: [1, 2], // the same isolate as before
    });
  }, 60_000);

  it("a facet of its class: its stub fails, and the next get() starts it over its database", async () => {
    expect(await answer(`/?facet&how=${how}`)).toEqual({
      before: 1,
      ended: expect.stringMatching(why),
      stub: expect.stringMatching(why),
      after: 2,
      deleted: 1,
    });
  }, 60_000);
});

describe("P686 the loader, over isolates that end", () => {
  /** Isolates served in this realm; `end(n)` ends isolate `n` by itself. */
  function isolates(serves: (n: number) => boolean = () => true) {
    const ends: ((why: Error) => void)[] = [];
    const spawn = () => {
      const { port1, port2 } = new MessageChannel();
      const n = ends.length;
      if (serves(n))
        serveIsolate(port2 as unknown as PortLike, async () => ({
          default: { fetch: () => new Response(`isolate ${n}`) },
        }));
      const ended = new Promise<Error>((r) => ends.push(r));
      const terminate = () => {
        port1.close();
        port2.close();
      };
      return { port: port1 as unknown as PortLike, terminate, ended };
    };
    return { ends, spawn };
  }
  // biome-ignore lint/suspicious/noExplicitAny: a WorkerCode is all the loader reads
  const code = { compatibilityDate: "2026-01-01", mainModule: "m.js", modules: {} } as any;

  it("one that ends while its code loads fails the load", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { ends, spawn } = isolates(() => false);
    const load = isolatedModuleLoader({ spawn, prepare: async () => ({ source: "" }) });
    const loading = load("a", code);
    setTimeout(() => ends[0](new Error("no start")), 20);
    await expect(loading).rejects.toThrow('loaded Worker "a" ended: no start');
    await load.close();
  });

  it("a spare that ended is not taken by the next load", async () => {
    const { ends, spawn } = isolates((n) => n !== 1);
    const load = isolatedModuleLoader({ spawn, prepare: async () => ({ source: "" }) });
    await load("a", code); // isolate 0; the spares are 1 and 2
    ends[1](new Error("gone"));
    await new Promise((r) => setTimeout(r, 0));
    const b = (await load("b", code)) as { default: { fetch(r: Request): Promise<Response> } };
    expect(await (await b.default.fetch(new Request("http://x/"))).text()).toBe("isolate 2");
    await load.close();
  });

  it("in a browser, a Dedicated Worker that fails fails its load, and is terminated", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let terminated = 0;
    const load = browserIsolatedLoader({
      isolateScript: () => {
        const worker = Object.assign(new EventTarget(), {
          postMessage() {},
          terminate: () => void terminated++,
        });
        const error = Object.assign(new Event("error"), { message: "Uncaught Error: no start" });
        setTimeout(() => worker.dispatchEvent(error), 20);
        return worker as unknown as Worker;
      },
    });
    await expect(load("a", code)).rejects.toThrow('"a" ended: Uncaught Error: no start');
    await vi.waitFor(() => expect(terminated).toBe(3)); // and its two spares
  });
});
