import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { untilReady } from "./process-ready.js";

// The wait the interop tests give celld and cellb nodes to start (statewalker/cellb.dev#543): as
// long as the process is alive and still writing its log. On a fake clock, so that the machine's
// own load plays no part in the test of a wait made for load.
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** A started process as the wait sees it: its exit status and what it wrote so far. */
function startedProcess() {
  const status = { exitCode: null as number | null, signalCode: null as NodeJS.Signals | null };
  let log = "";
  return {
    p: status as unknown as ChildProcess,
    log: () => log,
    write: (line: string) => (log += `${line}\n`),
    exit: (code: number) => (status.exitCode = code),
  };
}

/**
 * Runs the wait with the clock moving a second at a time, `each(seconds)` called at each step (the
 * process's doing), and resolves what the wait did and when.
 */
async function wait(
  proc: ReturnType<typeof startedProcess>,
  each: (seconds: number) => void,
): Promise<{ why: string | undefined; seconds: number }> {
  let result: string | undefined | null = null;
  void untilReady(proc.p, proc.log, () => proc.log().includes("ready  http")).then(
    (why) => (result = why),
  );
  let seconds = 0;
  while (result === null && seconds < 3_600) {
    each(seconds);
    await vi.advanceTimersByTimeAsync(1_000);
    seconds++;
  }
  return { why: result ?? undefined, seconds };
}

describe("untilReady: a started node's wait", () => {
  it("waits past 30 s while the node keeps writing its log", async () => {
    // A start of two minutes, a line every 5 s: the fixed 30 s wait gave up on it.
    const proc = startedProcess();
    const r = await wait(proc, (s) => {
      if (s % 5 === 0) proc.write(`  ● step ${s}`);
      if (s === 120) proc.write("  ready  http://127.0.0.1:8787");
    });
    expect(r.why).toBeUndefined();
    expect(r.seconds).toBeGreaterThanOrEqual(120);
    expect(r.seconds).toBeLessThan(123);
  });

  it("gives up once the node has written nothing for a minute", async () => {
    const proc = startedProcess();
    const r = await wait(proc, (s) => {
      if (s < 10) proc.write(`  ● step ${s}`); // then hangs
    });
    expect(r.why).toBe("it wrote nothing for 60 s");
    expect(r.seconds).toBeGreaterThanOrEqual(69);
    expect(r.seconds).toBeLessThan(72);
  });

  it("gives up at once when the node exits", async () => {
    const proc = startedProcess();
    const r = await wait(proc, (s) => {
      if (s === 3) {
        proc.write("Error: Address already in use");
        proc.exit(1);
      }
    });
    expect(r.why).toBe("it exited (1)");
    expect(r.seconds).toBeLessThan(6);
  });

  it("gives up after 3 minutes when the node keeps logging but never gets ready", async () => {
    const proc = startedProcess();
    const r = await wait(proc, (s) => proc.write(`  ● retrying ${s}`));
    expect(r.why).toBe("not ready after 180 s");
    expect(r.seconds).toBeGreaterThanOrEqual(180);
    expect(r.seconds).toBeLessThan(183);
  });
});
