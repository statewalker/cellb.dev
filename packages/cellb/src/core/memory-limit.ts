/** The memory limit of a loaded Worker (`worker_loaders[].limits.memory_mb`), as workerd's. */

/** workerd's error of the calls to a Worker that ended over its memory limit. */
export const MEMORY_LIMIT_EXCEEDED = "Worker has exceeded memory limit.";

/** workerd's highest memory limit of a Worker, in MiB. */
const MAX_MEMORY_MB = 3584;

/** Refuses a memory limit workerd refuses; `name` says where it is set. */
export function checkMemoryMb(name: string, mb: unknown): void {
  if (mb === undefined) return;
  if (typeof mb !== "number" || !Number.isInteger(mb) || mb < 0)
    throw new Error(`${name} (${JSON.stringify(mb)}) must be a whole number of MiB, 0 or more.`);
  if (mb > MAX_MEMORY_MB) throw new Error(`${name} (${mb}) cannot exceed ${MAX_MEMORY_MB} MiB.`);
}

/** Whether `e` says that a Worker went over its memory limit. */
export const isMemoryLimit = (e: unknown): boolean =>
  e instanceof Error && e.message === MEMORY_LIMIT_EXCEEDED;
