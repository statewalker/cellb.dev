import { type ProcessVersion, workerdProcessVersion } from "./process-version.js";

// The Node.js version workerd reports for the project's flags (browserProjectRuntime sets it
// before the code, and with it this module, is evaluated; `null`: none), else a new project's.
const projectVersion = (globalThis as { __cellsProcessVersion?: ProcessVersion })
  .__cellsProcessVersion;
const reported = projectVersion === undefined ? workerdProcessVersion(true, true) : projectVersion;

/** A minimal `process` for browsers (nodejs_compat): env, nextTick, platform data. */
export const process: {
  env: Record<string, string>;
  argv: string[];
  platform: string;
  version?: string;
  versions?: Record<string, string>;
  nextTick: (fn: (...a: unknown[]) => void, ...args: unknown[]) => void;
  cwd: () => string;
  emitWarning: () => void;
} = {
  // The project's text `vars` when nodejs_compat populates process.env (browserProjectRuntime
  // sets this global before the code, and with it this module, is evaluated).
  env: ((globalThis as { __cellsProcessEnv?: Record<string, string> }).__cellsProcessEnv ??
    {}) as Record<string, string>,
  argv: [] as string[],
  platform: "browser",
  ...(reported && { version: reported.version, versions: { ...reported.versions } }),
  nextTick: (fn: (...a: unknown[]) => void, ...args: unknown[]) =>
    queueMicrotask(() => fn(...args)),
  cwd: () => "/",
  emitWarning: () => {},
};
export default process;
// Its members as named exports too, as workerd's node:process has them.
export const { env, argv, platform, version, versions, nextTick, cwd, emitWarning } = process;
