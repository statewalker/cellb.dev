/** How long after a failed `waitUntilDone` task the next call tries it again. */
export const RETRY_MOVE_MS = 5_000;

/**
 * Calls held until a promise settles (whatever its outcome, `waitFor`), or until a task succeeds
 * (`waitUntilDone`): while it fails, each call fails with its error (never runs as though there
 * were nothing to wait for), and the first call `RETRY_MOVE_MS` after a failure tries it again.
 */
export function readyGate() {
  let held: Promise<unknown> | undefined;
  let failed: { task: () => Promise<unknown>; at: number } | undefined;
  const attempt = (task: () => Promise<unknown>) => {
    failed = undefined;
    const p = task().then(
      () => undefined,
      (e) => {
        if (held === p) failed = { task, at: Date.now() };
        throw e;
      },
    );
    p.catch(() => {}); // the calls that wait for it report it
    held = p;
  };
  return {
    ready() {
      if (failed && Date.now() - failed.at >= RETRY_MOVE_MS) attempt(failed.task);
      return held;
    },
    waitFor(p: Promise<unknown>) {
      failed = undefined;
      held = p.then(
        () => undefined,
        () => undefined,
      );
    },
    waitUntilDone(task: () => Promise<unknown>) {
      attempt(task);
    },
  };
}

/**
 * One move at a time per key: a call while one runs (another node's, routed to the owner of the
 * object that moves) gets its outcome, so each node's call returns only once the data moved.
 */
export function once<T>(
  moving: Map<string, Promise<T>>,
  key: string,
  move: () => Promise<T>,
): Promise<T> {
  let p = moving.get(key);
  if (!p) {
    p = move().finally(() => moving.delete(key));
    moving.set(key, p);
  }
  return p;
}
