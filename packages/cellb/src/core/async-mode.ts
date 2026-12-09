/**
 * Where Node's AsyncLocalStorage runs: on AsyncContextFrame (the default from Node 24, or with
 * `--experimental-async-context-frame` on 22), or on `async_hooks`, where every promise pays a
 * hook. CellB's Durable Object calls carry their context through it, so on `async_hooks` about a
 * third of a call's CPU goes to it (statewalker/cellb.dev#290): reads ran 3–4× slower in process.
 * `cellb serve` relaunches itself with the flag; a program that loads CellB itself is warned.
 */

export const FRAME = "--experimental-async-context-frame";
export const NO_FRAME = "--no-experimental-async-context-frame";

const nodeMajor = (version: string) => Number(/^v?(\d+)/.exec(version)?.[1] ?? 0);
const mentions = (flag: string, execArgv: readonly string[], nodeOptions?: string) =>
  execArgv.includes(flag) || (nodeOptions ?? "").split(/\s+/).includes(flag);

interface Process {
  version?: string;
  versions?: { node?: string };
  release?: { name?: string };
  execArgv?: string[];
  env?: Record<string, string | undefined>;
}
const host = () => (globalThis as { process?: Process }).process;
/**
 * This process's Node version, when it is Node. Browser `process` polyfills (CellB's own
 * node:process, unenv's) answer `versions.node` too; only real Node says `release.name` "node".
 */
const nodeVersion = () => {
  const p = host();
  return p?.versions?.node && p.release?.name === "node" ? p.version : undefined;
};

/** The mode of this Node process, or of the one `at` describes; "none" outside Node. */
export function asyncLocalStorageMode(
  at: { version?: string; execArgv?: readonly string[]; nodeOptions?: string } = {
    version: nodeVersion(),
    execArgv: host()?.execArgv ?? [],
    nodeOptions: host()?.env?.NODE_OPTIONS,
  },
): "frame" | "async_hooks" | "none" {
  if (!at.version) return "none";
  const execArgv = at.execArgv ?? [];
  // A flag either way, in execArgv or NODE_OPTIONS, wins over the version's default.
  if (mentions(NO_FRAME, execArgv, at.nodeOptions)) return "async_hooks";
  if (mentions(FRAME, execArgv, at.nodeOptions)) return "frame";
  return nodeMajor(at.version) >= 24 ? "frame" : "async_hooks";
}

const warned = new Set<string>();

/**
 * Warns once per process when AsyncLocalStorage runs on async_hooks. `CELLB_ASYNC_HOOKS_OK=1`
 * silences it (a test run, or a choice made knowingly).
 */
export function warnIfAsyncHooks(
  at: {
    version?: string;
    execArgv?: readonly string[];
    nodeOptions?: string;
    env?: Record<string, string | undefined>;
    warn?: (message: string) => void;
    once?: Set<string>;
  } = {},
): void {
  const p = host();
  const version = "version" in at ? at.version : nodeVersion();
  const env = at.env ?? p?.env ?? {};
  const once = at.once ?? warned;
  if (once.has("async_hooks") || env.CELLB_ASYNC_HOOKS_OK === "1") return;
  const mode = asyncLocalStorageMode({
    version,
    execArgv: at.execArgv ?? p?.execArgv ?? [],
    nodeOptions: "nodeOptions" in at ? at.nodeOptions : env.NODE_OPTIONS,
  });
  if (mode !== "async_hooks") return;
  once.add("async_hooks");
  (at.warn ?? ((m: string) => console.warn(m)))(
    `cellb: AsyncLocalStorage runs on async_hooks in this Node (${version}): every promise pays ` +
      `for it, and Durable Object calls cost about three times the CPU. Run Node with ${FRAME} ` +
      "(the default from Node 24; `cellb serve` adds it), or set CELLB_ASYNC_HOOKS_OK=1 to keep it.",
  );
}
