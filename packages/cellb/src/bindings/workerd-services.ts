import type { FilesApi } from "@statewalker/webrun-files";
// @ts-expect-error — vendored JS (scripts/vendor-workerd-services.mjs)
import { kvService } from "../../vendor/workerd-services/kv.js";
// @ts-expect-error — vendored JS (scripts/vendor-workerd-services.mjs)
import { queuesService } from "../../vendor/workerd-services/queues.js";
import { asExecutionContext, DurableObject } from "../core/durable-object.js";
import type { ServicesBucket } from "../ports.js";
import { RefusedRow } from "./celld-migration.js";
import { ObjectStoreBucket } from "./cluster-bucket.js";
import { putThroughService, statusTextOf, WorkerdKvNamespace } from "./kv-workerd.js";
import { type IncomingMessage, messageBatch, queueCompat, WorkerdQueue } from "./queue-workerd.js";
import { bucketService } from "./r2-blobs.js";
import { ServiceResponse, serviceRequest, utf8Text } from "./workerd-headers.js";

// The cells an older CellB kept KV namespaces and queues in (celld's layout), which a project on
// a bucket opens to move their data in (celld-migration.ts).
export { type CelldCellsEnv, CelldKvCell, CelldQueueCell } from "./celld-migration.js";

/**
 * KV and Queues as `workerd serve` runs them: workerd's own services (`/workerd/kv.js` and
 * `/workerd/queues.js`, vendored unchanged from the release cellb records its conformance with)
 * on a cellb host, wired as cli/project.rs wires a project's `kv_namespaces` and `queues`:
 *
 * - KV is the Worker `<name>-kv`: its Durable Object class `KVNamespace` (uniqueKey
 *   `KVNamespace`, SQLite) is bound as `SHARD`, one object per namespace by `idFromName`, stored
 *   in the state directory's `kv/`; values over 64 KiB are blobs in its `BLOBS`, the writable disk
 *   `kv/blobs/`. A `kv_namespaces` binding is workerd's KV binding over that Worker with props
 *   `{"namespace": <id, else the binding name>}`. Between the two, headers and status texts carry
 *   their text as UTF-8, as workerd's do (workerd-headers.ts): a value's metadata may hold any.
 *   On a bucket several nodes share, as in a workerd cluster (`kv_services` when joining), `BLOBS`
 *   is the bucket's `services/kv/` (a `bucket` service of path `kv`, cluster-bucket.ts), which
 *   every node reads, `BLOB_CACHE` the node's disk `kv/blob-cache/`, and `CLUSTERED` true.
 * - Queues are the Worker `<name>-queues`: its class `QueueShard` (uniqueKey `QueueShard`) is
 *   `SHARD`, stored in `queues/`; `CONSUMERS` is each consumed queue's settings, and `worker` the
 *   service binding whose `queue()` handler receives their batches. A producer is workerd's
 *   Queue binding over that Worker with props `{"queue": <name>}`.
 *
 * So the state directory holds what workerd serve's `--data-dir` holds, in its format (see
 * `WORKERD_STATE` in core/workerd-state.ts for the object databases' paths).
 */

/** `workerd:bundled`, as one service of workerd serve's sees it (bundled-process.h). */
export interface BundledProcess {
  readonly processId: string;
  readonly clockSkew: number;
  advanceClock(deltaMs: number): void;
}

export function bundledProcess(): BundledProcess {
  let skew = 0;
  const processId = crypto.randomUUID();
  return {
    get processId() {
      return processId;
    },
    get clockSkew() {
      return skew;
    },
    advanceClock(deltaMs: number) {
      skew += Number(deltaMs);
    },
  };
}

/** A fetcher as a service binding: what the binding's subrequests reach. */
interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

/**
 * workerd's writable `disk` service over `files` below `root`: `GET`, `PUT` and `DELETE` of
 * `http://<any>/<path>`, a missing file 404, a directory listed as `[{name, type}]`.
 */
export function diskService(
  files: FilesApi,
  root: string,
): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> } {
  const pathOf = (url: string) => {
    const path = decodeURIComponent(new URL(url).pathname);
    if (path.split("/").some((s) => s === "..")) throw new Error("bad path");
    return `${root.replace(/\/+$/, "")}${path}`;
  };
  return {
    // As a service binding: `fetch(url, init)` too, as kv.js calls it.
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const request = input instanceof Request && !init ? input : new Request(input, init);
      let path: string;
      try {
        path = pathOf(request.url);
      } catch {
        return new Response(null, { status: 400 });
      }
      switch (request.method) {
        case "PUT":
          await files.write(path, [new Uint8Array(await request.arrayBuffer())]);
          return new Response(null, { status: 204 });
        case "DELETE":
          return new Response(null, { status: (await files.remove(path)) ? 204 : 404 });
        case "GET":
        case "HEAD": {
          const stats = await files.stats(path);
          if (!stats) return new Response(null, { status: 404 });
          if (stats.kind === "directory") {
            const entries: { name: string; type: string }[] = [];
            for await (const e of files.list(path))
              entries.push({ name: e.name, type: e.kind === "directory" ? "directory" : "file" });
            return Response.json(entries);
          }
          const chunks: Uint8Array[] = [];
          for await (const c of files.read(path)) chunks.push(c);
          const body = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
          let o = 0;
          for (const c of chunks) {
            body.set(c, o);
            o += c.byteLength;
          }
          return new Response(request.method === "HEAD" ? null : body, {
            headers: { "Content-Length": String(body.byteLength) },
          });
        }
        default:
          return new Response(null, { status: 405 });
      }
    },
  };
}

interface Engine {
  default: { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> };
}

/** How long after a failed `waitUntilDone` task the next call tries it again. */
export const RETRY_MOVE_MS = 5_000;

/**
 * Calls held until a promise settles (whatever its outcome, `waitFor`), or until a task succeeds
 * (`waitUntilDone`): while it fails, each call fails with its error (never runs as though there
 * were nothing to wait for), and the first call `RETRY_MOVE_MS` after a failure tries it again.
 */
function readyGate() {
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
 * A service as the move of an older CellB's data writes through it: an answer that refuses the
 * request itself (a 4xx, but a timeout or a rate limit) is that row's `RefusedRow`, with the
 * service's reason (its status text, or its body), so the row stays where it is and the others
 * move; any other failure stops the move.
 */
const refusingRows = (service: Fetcher): Fetcher => ({
  fetch: async (request) => {
    const r = await service.fetch(request);
    if (r.status < 400 || r.status >= 500 || r.status === 408 || r.status === 429) return r;
    const body = (await r.text().catch(() => "")).trim();
    let said = body;
    try {
      const parsed = JSON.parse(body) as unknown;
      if (typeof parsed === "string") said = parsed;
    } catch {}
    throw new RefusedRow(`${r.status} ${utf8Text(r.statusText) || said || statusTextOf(r)}`);
  },
});

const ctxWith = (props: unknown) =>
  asExecutionContext({
    props,
    waitUntil() {},
    passThroughOnException() {},
  });

// ---- KV ----------------------------------------------------------------------------------

/** The KV service of a project with `kv_namespaces` (cli/project.rs's `kv_services`). */
export function workerdKv(opts: {
  /** The state directory: `kv/blobs/`, or on a bucket `kv/blob-cache/`. */
  files: FilesApi;
  /**
   * The bucket the nodes or threads that run the project share: values over 64 KiB are its
   * objects `<prefix>kv/<namespace object id>/b/<random>`, where workerd's cluster keeps them
   * (`v1/services/kv/…` in a workerd cluster's bucket).
   */
  bucket?: ServicesBucket;
  /** A cluster's (a fleet's) bucket: blobs cached on the node's disk, and `CLUSTERED`. */
  clustered?: boolean;
}) {
  const bundled = bundledProcess();
  const engine = kvService({ DurableObject }, bundled, ServiceResponse) as Engine & {
    KVNamespace: new (ctx: unknown, env: unknown) => unknown;
  };
  // The service's env: SHARD, once the host has its namespace, BLOBS, and in a cluster
  // BLOB_CACHE and CLUSTERED.
  const env: Record<string, unknown> = {
    BLOBS: opts.bucket
      ? bucketService(new ObjectStoreBucket(opts.bucket.store, `${opts.bucket.prefix}kv/`))
      : diskService(opts.files, "/kv/blobs"),
  };
  if (opts.bucket && opts.clustered) {
    env.BLOB_CACHE = diskService(opts.files, "/kv/blob-cache");
    env.CLUSTERED = true;
  }
  const gate = readyGate();
  const fetcher = (namespace: string): Fetcher => ({
    fetch: (request) => engine.default.fetch(serviceRequest(request), env, ctxWith({ namespace })),
  });
  return {
    KVNamespace: engine.KVNamespace,
    env,
    /** Where the namespace's objects are kept, as workerd serve's disk and uniqueKey place them. */
    state: { dir: "kv/KVNamespace", uniqueKey: "KVNamespace" },
    /** A `kv_namespaces` binding: the namespace its `id` names, else its binding name. */
    binding: (namespace: string) =>
      new WorkerdKvNamespace(() => ({
        fetch: async (request) => {
          await gate.ready();
          return fetcher(namespace).fetch(request);
        },
      })),
    /**
     * A writer of the namespace that does not wait for `waitFor`, taking any expiration the service
     * takes (what the migration writes through).
     */
    direct: (namespace: string) => ({
      put: (
        key: string,
        value: ArrayBuffer | Uint8Array,
        options?: { expiration?: number; metadata?: unknown },
      ) => putThroughService(refusingRows(fetcher(namespace)), key, value, options),
    }),
    /** Holds the bindings' calls until `p` settles (a migration of older data). */
    waitFor: gate.waitFor,
    /** Holds the bindings' calls until `task` succeeds (a migration of older data, retried). */
    waitUntilDone: gate.waitUntilDone,
  };
}

// ---- Queues ------------------------------------------------------------------------------

/** A wrangler `queues.consumers` entry. */
export interface QueueConsumerConfig {
  queue: string;
  max_batch_size?: number;
  max_batch_timeout?: number;
  max_retries?: number;
  dead_letter_queue?: string;
  max_concurrency?: number;
  retry_delay?: number;
}

/** The Queues service of a project with `queues` (cli/project.rs's `queues_services`). */
export function workerdQueues(opts: {
  consumers: QueueConsumerConfig[];
  /** Runs the Worker's `queue(batch)` handler; it throws when the handler does. */
  runConsumer: (batch: unknown) => Promise<void>;
  compatibilityDate?: string;
  compatibilityFlags?: string[];
}) {
  const settings: Record<string, Record<string, unknown>> = {};
  for (const c of opts.consumers) {
    const s: Record<string, unknown> = { consumer: "worker" };
    if (c.max_batch_size !== undefined) s.maxBatchSize = c.max_batch_size;
    if (c.max_batch_timeout !== undefined) s.maxBatchTimeout = c.max_batch_timeout;
    if (c.max_retries !== undefined) s.maxRetries = c.max_retries;
    if (c.retry_delay !== undefined) s.retryDelay = c.retry_delay;
    if (c.max_concurrency !== undefined) s.maxConcurrency = c.max_concurrency;
    if (c.dead_letter_queue !== undefined) s.deadLetterQueue = c.dead_letter_queue;
    settings[c.queue] = s;
  }
  // As a JSON binding: parsed afresh, so the service cannot change the configuration.
  const env: Record<string, unknown> = { CONSUMERS: JSON.parse(JSON.stringify(settings)) };
  if (opts.consumers.length)
    env.worker = {
      // workerd's Fetcher.queue() (service_binding_extra_handlers): the consumer's queue event.
      async queue(queue: string, messages: IncomingMessage[], metadata?: unknown) {
        const { batch, settle } = messageBatch(
          queue,
          messages,
          metadata as { metrics?: Record<string, number> },
        );
        try {
          await opts.runConsumer(batch);
          return settle("ok");
        } catch (e) {
          console.error(e);
          return settle("exception");
        }
      },
    };
  // The service reads `env` when it loads (its consumers); SHARD is set once the host has it.
  const engine = queuesService({ DurableObject, env }, bundledProcess()) as Engine & {
    QueueShard: new (ctx: unknown, env: unknown) => unknown;
  };
  const compat = queueCompat(opts.compatibilityDate, opts.compatibilityFlags);
  const gate = readyGate();
  const fetcher = (queue: string): Fetcher => ({
    fetch: (request) => engine.default.fetch(request, env, ctxWith({ queue })),
  });
  return {
    QueueShard: engine.QueueShard,
    env,
    state: { dir: "queues/QueueShard", uniqueKey: "QueueShard" },
    /** A producer binding of `queue`. */
    producer: (queue: string, deliveryDelay?: number) =>
      new WorkerdQueue(
        () => ({
          fetch: async (request) => {
            await gate.ready();
            return fetcher(queue).fetch(request);
          },
        }),
        compat,
        deliveryDelay,
      ),
    /** The producer without waiting for `waitFor` (what the migration writes through). */
    direct: (queue: string) => new WorkerdQueue(() => refusingRows(fetcher(queue)), compat),
    /** Holds the producers' calls until `p` settles (a migration of older data). */
    waitFor: gate.waitFor,
    /** Holds the producers' calls until `task` succeeds (a migration of older data, retried). */
    waitUntilDone: gate.waitUntilDone,
  };
}
