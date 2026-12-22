// Shards whose OPFS pools outlive a run (statewalker/cellb.dev#274): shards-format.spec.ts starts
// a project's shards more than once over the same pools, drops a pool between runs, and reads the
// pools' file names while their workers hold them.
import { opfsPoolFileNames } from "../../../src/adapters/opfs-pool-names.js";
import { startProjectShards } from "../../../src/browser.js";

interface Job {
  project: { config: never; code: string };
  shards: number;
  /** The pools are `<name>-<shard>`. */
  name: string;
  format?: "celld" | "workerd";
  /** `?name=` of each request, sent one after another, each through the next shard. */
  requests: string[];
}

// biome-ignore lint/suspicious/noExplicitAny: the page's job runners
const w = window as any;
w.__runShardsKept = async (job: Job) => {
  try {
    const app = await startProjectShards({
      shards: job.shards,
      spawn: () => new Worker(new URL("./shard-worker.ts", import.meta.url), { type: "module" }),
      config: job.project.config,
      code: { bundle: job.project.code },
      name: job.name,
      ...(job.format ? { format: job.format } : {}),
    });
    try {
      const answers: (number | string)[] = [];
      for (const name of job.requests) {
        const res = await app.fetch(new Request(`http://browser/?name=${name}`));
        answers.push(
          res.status === 200 ? (await res.json()).n : `${res.status} ${await res.text()}`,
        );
      }
      // Read while the shards' workers hold their pools.
      const pools = await Promise.all(
        Array.from({ length: job.shards }, (_, i) => opfsPoolFileNames(`${job.name}-${i}`)),
      );
      return { ok: true, answers, pools };
    } finally {
      await app.close();
    }
  } catch (err) {
    return { ok: false, error: String((err as Error)?.stack ?? err) };
  }
};
w.__dropPool = async (pool: string) => {
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(`.${pool}`, { recursive: true }).catch(() => {});
};
