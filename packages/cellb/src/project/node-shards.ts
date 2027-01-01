/**
 * One project over several worker threads on Node, as `startProjectShards` runs one over several
 * browser workers: each thread hosts the project with a SQLite directory of its own and owns the
 * cells that `shardOf(id, shards)` gives it. A port links every two threads, so a Durable Object
 * call from any thread runs in the owner's. Ingress goes round robin over the threads.
 *
 *   main thread:  startProjectShards({ shards, dir, data?, files? })  → { fetch, shards, close }
 *   each thread:  node-shard-entry.ts (CellB's own module, as the project's bundle imports it)
 *
 * With `files`, the cells' LTX log goes to that FilesApi, served from the main thread over a port
 * per thread. The cells then belong to the FilesApi: a later run with another number of threads,
 * or empty data directories, opens them where the last one left off.
 *
 * R2's store and the Cache API's entries are the main thread's, which serves them to every thread
 * over a port of its own, as a multithreaded workerd keeps its local `bucket` and cache services
 * on its coordinator thread (statewalker/cellb.dev#540, #565): in `files` (`services/r2/`,
 * `cache/`), else in `data` (`r2/`, `cache/`), else in memory.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MessageChannel, type MessagePort, Worker } from "node:worker_threads";
import type { FilesApi } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { NodeFilesApi } from "@statewalker/webrun-files-node";
import { dataDirFormatOf } from "../adapters/node-sqlite.js";
import { adoptCacheEntries, CacheDirectory } from "../bindings/cache-directory.js";
import { workerdR2 } from "../bindings/r2-workerd.js";
import type { AccessOptions } from "../core/access.js";
import type { NetworkOptions } from "../core/network.js";
import { chooseStorageFormat, combinedFormat, type StorageFormat } from "../core/storage-format.js";
import { serveFilesApi } from "../ltx/files-rpc.js";
import type { RemoteRuntime } from "../transport/cells-http.js";
import { stripControl } from "../transport/cells-http.js";
import { connectRuntime, serveHandlerOverPort } from "../transport/port.js";
import { readWranglerConfig } from "./node-project.js";
import { ownModule } from "./own-module.js";
import { type SharedServices, sharedServicesHandler } from "./shared-services.js";

export interface NodeProjectShardsOptions {
  /** Number of worker threads. */
  shards: number;
  /** The project's folder (`wrangler.json(c)` and its `main`), as `loadNodeProject` takes. */
  dir: string;
  /**
   * A directory for the threads: thread `i` keeps its files in `<data>/s<i>`. Without `files`,
   * that is where its cells live, so the directory keeps the thread count it was made with and
   * refuses another. Memory without it.
   */
  data?: string;
  /**
   * Where the cells' LTX log goes (a folder, S3, memory), served from this thread over a port.
   * It is then the cells' only copy that lasts: each run restores them from it into temporary
   * files, so a later run may use another thread count.
   */
  files?: FilesApi;
  /** The addresses the Worker's fetch(), connect() and WebSocket may reach (public by default). */
  network?: NetworkOptions;
  /**
   * Cloudflare Access, which fills the Worker's `ctx.access`: `{ team, aud }` for a host real
   * Access stands in front of (each request needs Access's JWT, checked here, else 403), or
   * `"dev"` for the identity the project's `access.dev` invents, as `wrangler dev`. A host's
   * option only. Default: none, and `ctx.access` is undefined.
   */
  access?: AccessOptions;
  /**
   * The objects' storage format, every thread's. Default: the one the threads' directories hold
   * (celld's, deprecated, kept with one warning through `log`), else `CELLB_STORAGE_FORMAT`,
   * else workerd's; with `files`, celld's (its LTX log is celld's).
   */
  format?: StorageFormat;
  /** CellB's messages (data kept in celld's deprecated format); default `console.warn`. */
  log?: (message: string) => void;
}

/**
 * The format every thread keeps its objects in: the threads must agree (an object's id, which
 * routes it to its thread, is computed in its format), so it is chosen here, from all their
 * directories.
 */
function shardsFormatOf(opts: NodeProjectShardsOptions): StorageFormat | undefined {
  if (opts.files) return opts.format; // the LTX log's own (celld's) unless named
  const data = opts.data;
  return chooseStorageFormat(
    opts.format,
    () => {
      if (!data) return undefined;
      const script = readWranglerConfig(opts.dir).name ?? "worker";
      const found = Array.from({ length: opts.shards }, (_, i) =>
        dataDirFormatOf(join(data, `s${i}`), script),
      );
      return { format: combinedFormat(found), name: `data directory ${data}` };
    },
    opts.log,
  );
}

export interface NodeProjectShards {
  /** Ingress: a request to the project's Worker, in the next thread (round robin). */
  fetch(req: Request): Promise<Response>;
  /** The threads' runtimes, by shard number. */
  readonly shards: RemoteRuntime[];
  /** Closes every thread's runtime, then ends the threads. */
  close(): Promise<void>;
}

/**
 * The thread's script: a module that imports CellB's own `node-shard-entry`, not a bundle of it,
 * so that the thread holds one copy of CellB's modules, the one the project's bundle imports
 * (its `cloudflare:workers`, `cellb:ws`): what one copy registers about an object (an empty
 * status text, an immutable Headers, a manual body…), the other reads (statewalker/cellb.dev#566).
 * From the TypeScript sources (cellb's own tests) Node strips their types but resolves no `.js`
 * to `.ts`, so the script first registers a hook that does; the built package (`dist/`) needs none.
 */
function shardScript(): URL {
  const entry = pathToFileURL(ownModule(import.meta.dirname, "./node-shard-entry")).href;
  const lines = entry.endsWith(".ts")
    ? [
        'import { register } from "node:module";',
        `register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(TS_RESOLVE_HOOK)}`)});`,
      ]
    : [];
  lines.push(`await import(${JSON.stringify(entry)});`);
  return new URL(`data:text/javascript,${encodeURIComponent(lines.join("\n"))}`);
}

/** A `.js` import of a `.ts` file, from a `.ts` file, resolved to it. */
const TS_RESOLVE_HOOK = `export async function resolve(spec, ctx, next) {
  try {
    return await next(spec, ctx);
  } catch (err) {
    if (!spec.endsWith(".js") || !ctx.parentURL?.endsWith(".ts")) throw err;
    return next(spec.slice(0, -3) + ".ts", ctx);
  }
}`;

/** Runs one project over several worker threads, routing each request to the thread that owns its cell. */
export async function startProjectShards(
  opts: NodeProjectShardsOptions,
): Promise<NodeProjectShards> {
  if (!Number.isInteger(opts.shards) || opts.shards < 1)
    throw new Error(`startProjectShards: shards must be a positive integer, got ${opts.shards}`);
  if (opts.data && !opts.files) checkThreadCount(opts.data, opts.shards);
  const format = shardsFormatOf(opts);
  const shared = sharedServicesHandler(await sharedServices(opts));
  const script = shardScript();
  const workers = Array.from(
    { length: opts.shards },
    (_, i) =>
      new Worker(script, {
        workerData: {
          shard: i,
          shards: opts.shards,
          dir: opts.dir,
          data: opts.data && join(opts.data, `s${i}`),
          network: opts.network,
          access: opts.access,
          format,
        },
      }),
  );
  const ask = (w: Worker, msg: Record<string, unknown>, transfer: MessagePort[]) =>
    new Promise<{ ok: boolean; error?: string }>((resolve) => {
      const { port1, port2 } = new MessageChannel();
      const onExit = (code: number) => resolve({ ok: false, error: `thread exited (${code})` });
      w.once("exit", onExit);
      port1.once("message", (r) => {
        w.off("exit", onExit);
        port1.close();
        resolve(r);
      });
      w.postMessage({ ...msg, reply: port2 }, [port2, ...transfer]);
    });
  const stops: (() => void | Promise<void>)[] = [];
  const end = async () => {
    for (const stop of stops) await stop();
    await Promise.all(workers.map((w) => w.terminate()));
  };
  try {
    // A channel between every two threads: one end links (sends to), the other is served.
    const peers = workers.map(() => [] as { shard: number; role: string; port: MessagePort }[]);
    for (let i = 0; i < opts.shards; i++)
      for (let j = 0; j < opts.shards; j++) {
        if (i === j) continue;
        const { port1, port2 } = new MessageChannel();
        peers[i].push({ shard: j, role: "link", port: port1 });
        peers[j].push({ shard: i, role: "serve", port: port2 });
      }
    const ingress = workers.map(() => new MessageChannel());
    const started = await Promise.all(
      workers.map(async (w, i) => {
        let files: MessagePort | undefined;
        if (opts.files) {
          const ch = new MessageChannel();
          stops.push(serveFilesApi(ch.port1 as never, opts.files));
          files = ch.port2;
        }
        // R2's store and the cache, which every thread reaches here.
        const services = new MessageChannel();
        stops.push(await serveHandlerOverPort(services.port1 as never, shared));
        return ask(
          w,
          { peers: peers[i], ingress: ingress[i].port2, files, services: services.port2 },
          [
            ingress[i].port2,
            ...peers[i].map((p) => p.port),
            ...(files ? [files] : []),
            services.port2,
          ],
        );
      }),
    );
    const failed = started.find((r) => !r.ok);
    if (failed) throw new Error(`a project shard did not start: ${failed.error}`);
    // Public ingress: a client's own control headers would address objects and entrypoints past the
    // Worker, and past `access` (transport/cells-http.ts, "TRUST MODEL").
    const remotes = (await Promise.all(ingress.map((c) => connectRuntime(c.port1 as never)))).map(
      (r) => ({ ...r, fetch: (req: Request) => r.fetch(stripControl(req)) }),
    );
    let next = 0;
    return {
      fetch: (req) => remotes[next++ % remotes.length].fetch(req),
      shards: remotes,
      async close() {
        try {
          await Promise.all(remotes.map((r) => r.close()));
          const closed = await Promise.all(workers.map((w) => ask(w, { type: "close" }, [])));
          const failed = closed.find((r) => !r.ok);
          // A thread's last flush to the FilesApi failed: its latest commits may not be there.
          if (failed) throw new Error(`a project shard did not close: ${failed.error}`);
        } finally {
          await end();
        }
      },
    };
  } catch (err) {
    await end();
    throw err;
  }
}

/**
 * The services every thread reaches on the main thread: R2's store, in `files`' `services/r2/`
 * (else `<data>/r2/`, else memory), and the Cache API's entries, in `files`' `cache/` (else
 * `<data>/cache/`, else memory). What each thread kept apart before (in `<data>/s<i>/files/`
 * `r2/` and `cache/`) moves in first: of an R2 object several threads kept, the newest
 * (`LocalBucketStore.adopt`), of a cache entry the one there already (`adoptCacheEntries`).
 */
async function sharedServices(opts: NodeProjectShardsOptions): Promise<SharedServices> {
  const data = opts.data;
  const files = opts.files ?? (data ? new NodeFilesApi({ rootDir: data }) : new MemFilesApi());
  const r2 = workerdR2(files, opts.files ? "/services/r2" : "/r2");
  const cache = new CacheDirectory(files, { root: "/cache" });
  if (data && existsSync(data))
    for (const e of readdirSync(data, { withFileTypes: true })) {
      if (!e.isDirectory() || !/^s\d+$/.test(e.name)) continue;
      const own = join(data, e.name, "files");
      const ownFiles = new NodeFilesApi({ rootDir: own });
      if (existsSync(join(own, "r2"))) await r2.store.adopt(workerdR2(ownFiles).store);
      if (existsSync(join(own, "cache")))
        await adoptCacheEntries(ownFiles, "/cache", files, "/cache");
    }
  return { r2, cache };
}

/**
 * Without a shared log, a cell lives in the data directory of the thread `shardOf(id, shards)`
 * gives it: another thread count would open some cells empty in other threads' directories, and
 * leave their data behind. The directory keeps the count it was made with.
 */
function checkThreadCount(data: string, shards: number): void {
  const file = join(data, "shards.json");
  if (existsSync(file)) {
    const made = (JSON.parse(readFileSync(file, "utf8")) as { shards?: number }).shards;
    if (made !== shards)
      throw new Error(
        `startProjectShards: ${data} holds the cells of ${made} threads, not ${shards}: ` +
          "use that count, or keep the cells on a FilesApi (`files`) to change it",
      );
    return;
  }
  mkdirSync(data, { recursive: true });
  writeFileSync(file, `${JSON.stringify({ shards })}\n`);
}
