import type { FilesApi } from "@statewalker/webrun-files";

/**
 * A lock over a store kept in a FilesApi directory, excluding every runtime over that
 * directory, as `workerd serve`'s R2 store (services/bucket/local.rs `Local::locked`) excludes
 * every process with a file lock on its `lock` file (statewalker/cellb.dev#519):
 *
 * - in a browser, a Web Lock named after the directory: every tab and worker of the origin,
 *   released by the browser when its holder goes;
 * - elsewhere (Node), a lock file created exclusively (`createExclusive`, `O_CREAT | O_EXCL`)
 *   at `<dir>/tmp/lock`: every process and thread over the directory. Its holder rewrites it
 *   every {@link HEARTBEAT_MS}; a waiter takes over a file no one has rewritten for
 *   {@link STALE_MS}, or for two heartbeats when the process it names is gone. Being in
 *   `tmp/`, a file a crash left is also swept as workerd sweeps temporaries;
 * - a storage that can create nothing exclusively: the calls of this process only.
 *
 * (The JavaScript host cannot take workerd's own `flock`, so CellB and a `workerd serve` over
 * one data directory at the same time still do not exclude each other.)
 *
 * Calls of one process over one storage and directory always queue in order first.
 */
export type Locked = <T>(fn: () => Promise<T>) => Promise<T>;

export const HEARTBEAT_MS = 2_000;
export const STALE_MS = 15_000;
const MAX_WAIT_STEP_MS = 100;

/** A tiny async mutex: `run(fn)` runs `fn` after every earlier call has finished. */
export function mutex(): Locked {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };
}

const locks = new WeakMap<FilesApi, Map<string, Locked>>();

/** The lock of the store in `dir` of `files` (one per storage and directory in this process). */
export function storeLock(files: FilesApi, dir: string): Locked {
  let byDir = locks.get(files);
  if (!byDir) {
    byDir = new Map();
    locks.set(files, byDir);
  }
  const found = byDir.get(dir);
  if (found) return found;
  const made = makeLock(files, dir);
  byDir.set(dir, made);
  return made;
}

interface WebLocks {
  request<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

const isNode = () =>
  typeof (globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node ===
  "string";

function webLocks(): WebLocks | undefined {
  if (isNode()) return undefined; // Node's Web Locks reach one process only.
  return (globalThis as { navigator?: { locks?: WebLocks } }).navigator?.locks;
}

function makeLock(files: FilesApi, dir: string): Locked {
  const local = mutex();
  const web = webLocks();
  if (web) return (fn) => local(() => web.request(`cellb:store-lock:${dir}`, fn));
  if (!files.createExclusive) return local;
  const path = `${dir}/tmp/lock`;
  return (fn) =>
    local(async () => {
      await acquire(files, path);
      const beat = heartbeat(files, path);
      try {
        return await fn();
      } finally {
        await beat.stop();
        await files.remove(path);
      }
    });
}

const encoder = new TextEncoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const content = () => [encoder.encode(JSON.stringify({ pid: pidOf(), at: Date.now() }))];

function pidOf(): number | undefined {
  return (globalThis as { process?: { pid?: number } }).process?.pid;
}

/** Whether the process `pid` (of this machine) is gone; undefined when it cannot be told. */
function processGone(pid: unknown): boolean | undefined {
  const proc = (globalThis as { process?: { kill?: (pid: number, sig: number) => void } }).process;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || !proc?.kill)
    return undefined;
  try {
    proc.kill(pid, 0);
    return false;
  } catch (e) {
    const code = (e as { code?: string }).code;
    return code === "ESRCH" ? true : code === "EPERM" ? false : undefined;
  }
}

async function readHolder(files: FilesApi, path: string): Promise<{ pid?: unknown }> {
  try {
    const chunks: Uint8Array[] = [];
    for await (const c of files.read(path)) chunks.push(c);
    const text = new TextDecoder().decode(
      chunks.length === 1 ? chunks[0] : new Uint8Array(chunks.flatMap((c) => [...c])),
    );
    const held = JSON.parse(text);
    return typeof held === "object" && held ? held : {};
  } catch {
    return {};
  }
}

/** Whether the lock file at `path` was left by a holder that is gone. */
async function stale(files: FilesApi, path: string): Promise<number | undefined> {
  const s = await files.stats(path);
  if (s?.kind !== "file") return undefined;
  const age = Date.now() - s.lastModified;
  if (age >= STALE_MS) return s.lastModified;
  if (age >= 2 * HEARTBEAT_MS && processGone((await readHolder(files, path)).pid))
    return s.lastModified;
  return undefined;
}

async function acquire(files: FilesApi, path: string) {
  const create = files.createExclusive as NonNullable<FilesApi["createExclusive"]>;
  for (let wait = 5; ; wait = Math.min(wait * 2, MAX_WAIT_STEP_MS)) {
    if (await create.call(files, path, content())) return;
    const since = await stale(files, path);
    if (since !== undefined) await breakStale(files, path, since);
    else await sleep(wait);
  }
}

/** Removes the stale lock file at `path`, if it is still the one found stale, by one waiter. */
async function breakStale(files: FilesApi, path: string, since: number) {
  const breaker = `${path}.break`;
  const create = files.createExclusive as NonNullable<FilesApi["createExclusive"]>;
  if (!(await create.call(files, breaker, content()))) {
    // Another waiter is breaking it; a breaker that died meanwhile is itself stale.
    const s = await files.stats(breaker);
    if (s?.kind === "file" && Date.now() - s.lastModified >= STALE_MS) await files.remove(breaker);
    await sleep(5);
    return;
  }
  try {
    const s = await files.stats(path);
    if (s?.kind === "file" && s.lastModified === since) await files.remove(path);
  } finally {
    await files.remove(breaker);
  }
}

/** Rewrites the lock file every heartbeat while it is held. */
function heartbeat(files: FilesApi, path: string) {
  let pending: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    pending = pending.then(() => files.write(path, content())).catch(() => {});
  }, HEARTBEAT_MS);
  (timer as { unref?: () => void }).unref?.();
  return {
    async stop() {
      clearInterval(timer);
      await pending;
    },
  };
}
