// Worker code's timers as workerd gives them (statewalker/cellb.dev#582): numbers, or node:timers'
// `Timeout` objects under enable_nodejs_global_timers, over the host's timers (the gated ones in
// a project: the input gate, a callback's exception logged). The conformance scenarios
// `global-timers`, `global-timers-numbers` and `global-timers-object` check them against workerd
// serve; these check what a scenario cannot see.
import { promisify } from "node:util";
import { loadProject } from "@statewalker/cellb/node";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, test } from "vitest";
import { nodeGlobalTimers, numberTimers, type TimerFunctions } from "../src/core/workerd-timers.js";

/** The realm's timers, counting what reaches them. */
function hostTimers() {
  const live = new Set<unknown>();
  const host: TimerFunctions & { live: Set<unknown> } = {
    live,
    setTimeout: (h, ms, ...a) => {
      const handle = setTimeout(
        (...args: unknown[]) => {
          live.delete(handle);
          (h as (...x: unknown[]) => void)(...args);
        },
        ms as number,
        ...a,
      );
      live.add(handle);
      return handle;
    },
    setInterval: (h, ms, ...a) => {
      const handle = setInterval(h as () => void, ms as number, ...a);
      live.add(handle);
      return handle;
    },
    clearTimeout: (t) => {
      live.delete(t);
      clearTimeout(t as NodeJS.Timeout);
    },
    clearInterval: (t) => {
      live.delete(t);
      clearInterval(t as NodeJS.Timeout);
    },
  };
  return host;
}

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Host timers that fire only when told, in the order they were set. */
function manualTimers() {
  const pending = new Map<
    number,
    { run: (...a: unknown[]) => unknown; ms: unknown; args: unknown[] }
  >();
  let last = 0;
  const set = (h: unknown, ms: unknown, ...args: unknown[]) => {
    pending.set(++last, { run: h as (...a: unknown[]) => unknown, ms, args });
    return last;
  };
  const host: TimerFunctions = {
    setTimeout: set,
    setInterval: set,
    clearTimeout: (t) => pending.delete(t as number),
    clearInterval: (t) => pending.delete(t as number),
  };
  /** The delays waiting now, and runs the first. */
  const fire = () => {
    const [[id, timer]] = pending;
    pending.delete(id);
    timer.run(...timer.args);
  };
  const delays = () => [...pending.values()].map((t) => t.ms);
  return { host, fire, delays };
}

describe("numberTimers", () => {
  test("numbers over the host's handles, forgotten once fired or cleared", async () => {
    const host = hostTimers();
    const timers = numberTimers(host);
    const fired: string[] = [];
    const once = timers.setTimeout(() => fired.push("once"), 5);
    const cleared = timers.setTimeout(() => fired.push("cleared"), 5);
    const repeat = timers.setInterval(() => fired.push("repeat"), 5);
    expect([typeof once, typeof repeat]).toEqual(["number", "number"]);
    timers.clearTimeout(String(cleared));
    await settle(30);
    timers.clearTimeout(repeat);
    expect(fired).toContain("once");
    expect(fired).toContain("repeat");
    expect(fired).not.toContain("cleared");
    expect(host.live.size).toBe(0);
  });

  test("a delay as workerd reads it, past a host's limit in several waits", () => {
    const { host, fire, delays } = manualTimers();
    const timers = numberTimers(host);
    const fired: number[] = [];
    // A whole number of ms from 0 to 100 years.
    for (const ms of [Number.NaN, -5, "1.9", undefined, null]) timers.setTimeout(() => {}, ms);
    expect(delays()).toEqual([0, 0, 1, 0, 0]);
    for (let i = 0; i < 5; i++) fire();
    timers.setTimeout(() => fired.push(1), 2 ** 31 + 5);
    expect(delays()).toEqual([2 ** 31 - 1]);
    fire();
    expect(delays()).toEqual([6]);
    expect(fired).toEqual([]);
    fire();
    expect(fired).toEqual([1]);
    // Cleared between its waits.
    const id = timers.setTimeout(() => fired.push(2), 1e20);
    fire();
    expect(delays()).toEqual([2 ** 31 - 1]);
    timers.clearTimeout(id);
    expect(delays()).toEqual([]);
    // An interval that long waits again after each call.
    const repeat = timers.setInterval(() => fired.push(3), 2 ** 32);
    fire();
    fire();
    expect(delays()).toEqual([2 ** 32 - 2 * (2 ** 31 - 1)]);
    fire();
    expect(fired).toEqual([1, 3]);
    expect(delays()).toEqual([2 ** 31 - 1]);
    timers.clearInterval(repeat);
    expect(delays()).toEqual([]);
  });

  test("util.promisify() of the numbers' setTimeout calls it with a callback last", async () => {
    const timers = numberTimers(hostTimers());
    const wait = promisify(timers.setTimeout) as (delay: number, value: string) => Promise<unknown>;
    await expect(wait(1, "v")).rejects.toThrow(
      "Failed to execute 'setTimeout' on 'ServiceWorkerGlobalScope': parameter 1 is not of type 'function'.",
    );
  });

  test("a host's own handle (node:timers') is the host's to clear", async () => {
    const host = hostTimers();
    const timers = numberTimers(host);
    let fired = false;
    const own = host.setTimeout(() => {
      fired = true;
    }, 5);
    timers.clearTimeout(own);
    await settle(30);
    expect(fired).toBe(false);
  });
});

describe("nodeGlobalTimers", () => {
  test("a Timeout whose number clears it, refresh() gives it another", async () => {
    const host = hostTimers();
    const timers = nodeGlobalTimers(numberTimers(host));
    let count = 0;
    const t = timers.setTimeout(() => count++, 5);
    const first = +t;
    t.refresh();
    expect(+t).not.toBe(first);
    expect(host.live.size).toBe(1);
    timers.clearTimeout(+t);
    await settle(30);
    expect(count).toBe(0);
    expect(host.live.size).toBe(0);
  });

  test("a delay over 2^31-1 ms fires after 1 ms, as in workerd", async () => {
    const timers = nodeGlobalTimers(numberTimers(hostTimers()));
    let fired = false;
    timers.setTimeout(() => {
      fired = true;
    }, 2 ** 31);
    await settle(30);
    expect(fired).toBe(true);
  });

  test("util.promisify(setTimeout) is timers/promises' setTimeout(), over the same timers", async () => {
    const host = hostTimers();
    const timers = nodeGlobalTimers(numberTimers(host));
    const wait = promisify(timers.setTimeout) as (
      delay?: unknown,
      value?: unknown,
      options?: unknown,
    ) => Promise<unknown>;
    expect(await wait(1, "v")).toBe("v");
    const reason = new Error("stop");
    await expect(wait(1, "v", { signal: AbortSignal.abort(reason) })).rejects.toMatchObject({
      name: "AbortError",
      code: "ABORT_ERR",
      message: "The operation was aborted",
      cause: reason,
    });
    const controller = new AbortController();
    const later = wait(1000, "late", { signal: controller.signal });
    expect(host.live.size).toBe(1);
    controller.abort(reason);
    await expect(later).rejects.toMatchObject({ name: "AbortError", cause: reason });
    expect(host.live.size).toBe(0);
  });

  test("timers/promises' setTimeout() words a delay that is no number as node:util does", async () => {
    const timers = nodeGlobalTimers(numberTimers(hostTimers()));
    const wait = promisify(timers.setTimeout) as (delay?: unknown) => Promise<unknown>;
    const received = async (value: unknown) =>
      ((await wait(value).catch((e) => e)) as Error).message.split(" Received ")[1];
    expect(await Promise.all([class {}, () => {}, function named() {}].map(received))).toEqual([
      "type function ([class (anonymous)])",
      "type function ([Function (anonymous)])",
      "function named",
    ]);
  });

  test("a Timeout Worker code makes itself goes through the same timers", async () => {
    const host = hostTimers();
    const timers = nodeGlobalTimers(numberTimers(host));
    let fired = 0;
    const t = new timers.Timeout(() => fired++, 5);
    expect(host.live.size).toBe(1);
    expect(t.hasRef()).toBe(false);
    timers.clearTimeout(t);
    expect(host.live.size).toBe(0);
    expect(() => timers.Timeout.prototype.hasRef.call({})).toThrow(TypeError);
    await settle(20);
    expect(fired).toBe(0);
  });

  test("a callback that is no function: node:validators' error", () => {
    const timers = nodeGlobalTimers(numberTimers(hostTimers()));
    const refusal = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return {
          error: e instanceof TypeError,
          code: (e as { code?: string }).code,
          text: String(e),
        };
      }
      return "accepted";
    };
    expect(refusal(() => timers.setTimeout("it's", 1))).toEqual({
      error: true,
      code: "ERR_INVALID_ARG_TYPE",
      text: `TypeError [ERR_INVALID_ARG_TYPE]: The "callback" argument must be of type function. Received type string ("it's")`,
    });
    expect(refusal(() => timers.setInterval(null, 1))).toMatchObject({
      text: `TypeError [ERR_INVALID_ARG_TYPE]: The "callback" argument must be of type function. Received null`,
    });
    // node:util's inspect() of the value: its quotes, escapes, and 25 characters.
    const received = (value: unknown) =>
      (refusal(() => timers.setTimeout(value, 1)) as { text: string }).text.split(" Received ")[1];
    expect(
      [
        `a'b"c`,
        "a'b\"c`d",
        "tab\tnew\nline\u0001\u007f\u0085",
        "\ud800x",
        Symbol("s"),
        10n,
        -0,
        true,
      ].map(received),
    ).toEqual([
      "type string (`a'b\"c`)",
      "type string ('a\\'b\"c`d')",
      "type string ('tab\\tnew\\nline\\x01\\x7F\\x...)",
      "type string ('\\ud800x')",
      "type symbol (Symbol(s))",
      "type bigint (10n)",
      "type number (-0)",
      "type boolean (true)",
    ]);
    expect([Object.create(null), new Map()].map(received)).toEqual([
      "[Object: null prototype] {}",
      "an instance of Map",
    ]);
  });
});

describe("in a project on Node", () => {
  test("node:timers' own handles clear through the global clearTimeout", async () => {
    const files = new MemFilesApi();
    const encoder = new TextEncoder();
    const worker = `import * as timers from "node:timers";
export default {
  async fetch() {
    let fired = false;
    clearTimeout(timers.setTimeout(() => { fired = true; }, 5));
    await new Promise((r) => setTimeout(r, 40));
    return Response.json({ fired, global: typeof setTimeout(() => {}, 1) });
  },
};
`;
    await files.write("/index.js", [encoder.encode(worker)]);
    const config = { name: "t", main: "index.js", compatibility_date: "2026-12-17" };
    await files.write("/wrangler.json", [encoder.encode(JSON.stringify(config))]);
    const project = await loadProject(files);
    try {
      const response = await project.fetch(new Request("http://localhost/"));
      expect(await response.json()).toEqual({ fired: false, global: "object" });
    } finally {
      await project.close();
    }
  }, 30_000);

  // A bundle that declares the names itself (a browser bundle's injected timers, loaded again:
  // `var setTimeout = … ?? ((...a) => globalThis.setTimeout(...a))`) reads the global object's
  // through it, never its own declaration (which recursed until the stack ran out), and an
  // assignment to the global object's stays the bundle's.
  test("code declaring setTimeout or self itself reads the global object's", async () => {
    const files = new MemFilesApi();
    const encoder = new TextEncoder();
    const worker = `var setTimeout = (globalThis.__absent ?? {}).gated ?? ((...a) => globalThis.setTimeout(...a));
var clearTimeout = (h) => self.clearTimeout(h);
const self = globalThis.self;
const mine = () => "mine";
globalThis.setInterval = mine;
export default {
  async fetch() {
    await new Promise((r) => setTimeout(r, 1));
    clearTimeout(setTimeout(() => {}, 1000));
    return Response.json({
      self: self === globalThis,
      timeout: typeof globalThis.setTimeout(() => {}, 1),
      assigned: globalThis.setInterval === mine,
    });
  },
};
`;
    await files.write("/index.js", [encoder.encode(worker)]);
    const config = { name: "t", main: "index.js", compatibility_date: "2026-12-17" };
    await files.write("/wrangler.json", [encoder.encode(JSON.stringify(config))]);
    const hostSetInterval = globalThis.setInterval;
    const project = await loadProject(files);
    try {
      const response = await project.fetch(new Request("http://localhost/"));
      expect(await response.json()).toEqual({ self: true, timeout: "object", assigned: true });
      expect(globalThis.setInterval).toBe(hostSetInterval);
    } finally {
      await project.close();
    }
  }, 30_000);
});
