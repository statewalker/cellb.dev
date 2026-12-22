/** A minimal `process` for browsers (nodejs_compat): env, nextTick, platform data. */

/** The Worker's `queueMicrotask` (its host's Workers globals), else the realm's. */
const workerQueueMicrotask = (callback: () => void): void =>
  (
    (globalThis as { __cellsGlobals?: { queueMicrotask?: (cb: () => void) => void } })
      .__cellsGlobals?.queueMicrotask ?? queueMicrotask
  )(callback);

export const process = {
  // The project's text `vars` when nodejs_compat populates process.env (browserProjectRuntime
  // sets this global before the code, and with it this module, is evaluated).
  env: ((globalThis as { __cellsProcessEnv?: Record<string, string> }).__cellsProcessEnv ??
    {}) as Record<string, string>,
  argv: [] as string[],
  platform: "browser",
  version: "v22.0.0",
  versions: { node: "22.0.0" },
  // workerd's (src/node/internal/internal_process.ts): `queueMicrotask(() => { cb(...args); })`,
  // so what a tick throws is reported at the Worker's global, a callback that is no function
  // throwing `cb is not a function` when its tick runs (statewalker/cellb.dev#594).
  nextTick: (cb: unknown, ...args: unknown[]) =>
    workerQueueMicrotask(() => {
      if (typeof cb !== "function") throw new TypeError("cb is not a function");
      cb(...args);
    }),
  cwd: () => "/",
  emitWarning: () => {},
};
export default process;
// Its members as named exports too, as workerd's node:process has them.
export const { env, argv, platform, version, versions, nextTick, cwd, emitWarning } = process;
