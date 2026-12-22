import type { ChildProcess } from "node:child_process";

/** How long `untilReady` waits: see there. */
export interface ReadyWait {
  /** Gives up once the process has written nothing for this long (ms). Default 60 s. */
  quietMs?: number;
  /** Gives up after this long (ms) in any case. Default 3 min. */
  maxMs?: number;
}

/**
 * Waits until `ready()` holds for a process a test started (a celld or cellb node), for as long
 * as the process is alive and still writing its log: on a loaded machine a node starts slowly but
 * keeps logging each step of its start (celld: the storage, the bundle, the isolates, its lease,
 * readiness), where a hung one goes quiet. A fixed 30 s wait failed slow starts at load 16 on 4
 * cores (statewalker/cellb.dev#543). Gives up when the process exits, when it has written nothing
 * for `quietMs`, or after `maxMs`. Resolves undefined once `ready()` holds, else why it gave up.
 */
export async function untilReady(
  p: ChildProcess,
  output: () => string,
  ready: () => boolean,
  { quietMs = 60_000, maxMs = 180_000 }: ReadyWait = {},
): Promise<string | undefined> {
  const start = Date.now();
  let written = output().length;
  let lastWrite = start;
  for (;;) {
    if (ready()) return undefined;
    if (p.exitCode !== null || p.signalCode !== null)
      return `it exited (${p.exitCode ?? p.signalCode})`;
    const now = Date.now();
    if (output().length !== written) {
      written = output().length;
      lastWrite = now;
    }
    if (now - lastWrite >= quietMs) return `it wrote nothing for ${quietMs / 1000} s`;
    if (now - start >= maxMs) return `not ready after ${maxMs / 1000} s`;
    await new Promise((r) => setTimeout(r, 100));
  }
}
