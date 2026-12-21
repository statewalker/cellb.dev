import type { FilesApi } from "@statewalker/webrun-files";
// @ts-expect-error — vendored JS (scripts/vendor-workerd-services.mjs)
import { kvService } from "../../vendor/workerd-services/kv.js";
// @ts-expect-error — vendored JS (scripts/vendor-workerd-services.mjs)
import { queuesService } from "../../vendor/workerd-services/queues.js";
import { asExecutionContext, DurableObject } from "../core/durable-object.js";
import { deserialize } from "../v8/serialize.js";
import { jsgInt, WorkerdKvNamespace } from "./kv-workerd.js";
import { queueCompat, WorkerdQueue } from "./queue-workerd.js";

/**
 * KV and Queues as `workerd serve` runs them: workerd's own services (`/workerd/kv.js` and
 * `/workerd/queues.js`, vendored unchanged from the release cellb records its conformance with)
 * on a cellb host, wired as cli/project.rs wires a project's `kv_namespaces` and `queues`:
 *
 * - KV is the Worker `<name>-kv`: its Durable Object class `KVNamespace` (uniqueKey
 *   `KVNamespace`, SQLite) is bound as `SHARD`, one object per namespace by `idFromName`, stored
 *   in the state directory's `kv/`; values over 64 KiB are blobs in its `BLOBS`, the writable disk
 *   `kv/blobs/`. A `kv_namespaces` binding is workerd's KV binding over that Worker with props
 *   `{"namespace": <id, else the binding name>}`.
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

/** Calls held until a promise settles (whatever its outcome). */
function readyGate() {
  let held: Promise<unknown> | undefined;
  return {
    ready: () => held,
    waitFor(p: Promise<unknown>) {
      held = p.then(
        () => undefined,
        () => undefined,
      );
    },
  };
}

const ctxWith = (props: unknown) =>
  asExecutionContext({
    props,
    waitUntil() {},
    passThroughOnException() {},
  });

// ---- KV ----------------------------------------------------------------------------------

/** The KV service of a project with `kv_namespaces` (cli/project.rs's `kv_services`). */
export function workerdKv(opts: { files: FilesApi }) {
  const bundled = bundledProcess();
  const engine = kvService({ DurableObject }, bundled) as Engine & {
    KVNamespace: new (ctx: unknown, env: unknown) => unknown;
  };
  // The service's env: SHARD, once the host has its namespace, and BLOBS.
  const env: Record<string, unknown> = { BLOBS: diskService(opts.files, "/kv/blobs") };
  const gate = readyGate();
  const fetcher = (namespace: string): Fetcher => ({
    fetch: (request) => engine.default.fetch(request, env, ctxWith({ namespace })),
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
    /** The binding without waiting for `waitFor` (what the migration writes through). */
    direct: (namespace: string) => new WorkerdKvNamespace(() => fetcher(namespace)),
    /** Holds the bindings' calls until `p` settles (a migration of older data). */
    waitFor: gate.waitFor,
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

/** A message as queues.js hands it to `worker.queue()`. */
interface IncomingMessage {
  id: string;
  timestamp: Date;
  attempts: number;
  body?: unknown;
  serializedBody?: Uint8Array;
}

/** What `queue()` answers, as workerd's Fetcher.queue() returns it (queue.c++'s QueueEventResult). */
interface QueueResult {
  outcome: string;
  ackAll: boolean;
  retryBatch: { retry: boolean; delaySeconds?: number };
  explicitAcks: string[];
  retryMessages: { msgId: string; delaySeconds?: number }[];
}

const retryDelay = (options: unknown) => {
  const d = (options as { delaySeconds?: unknown } | undefined)?.delaySeconds;
  return d === undefined ? undefined : jsgInt(d);
};

/** queue.c++'s QueueEvent and QueueMessage: the batch a `queue()` handler receives. */
function messageBatch(
  queue: string,
  incoming: IncomingMessage[],
  metadata: { metrics?: Record<string, number> } | undefined,
) {
  const result = {
    ackAll: false,
    retryBatch: { retry: false } as { retry: boolean; delaySeconds?: number },
    explicitAcks: new Set<string>(),
    retries: new Map<string, number | undefined>(),
  };
  class Message {
    readonly id: string;
    readonly timestamp: Date;
    readonly body: unknown;
    readonly attempts: number;
    constructor(m: IncomingMessage) {
      this.id = m.id;
      this.timestamp = m.timestamp;
      this.attempts = m.attempts;
      this.body = m.serializedBody !== undefined ? deserialize(m.serializedBody) : m.body;
    }
    retry(options?: unknown) {
      if (result.ackAll)
        return console.warn(
          `Received a call to retry() on message ${this.id} after ackAll() was already called. Calling retry() on a message after calling ackAll() has no effect.`,
        );
      if (result.explicitAcks.has(this.id))
        return console.warn(
          `Received a call to retry() on message ${this.id} after ack() was already called. Calling retry() on a message after calling ack() has no effect.`,
        );
      const delay = retryDelay(options);
      result.retries.set(this.id, delay ?? result.retries.get(this.id));
    }
    ack() {
      if (result.ackAll) return;
      if (result.retryBatch.retry)
        return console.warn(
          `Received a call to ack() on message ${this.id} after retryAll() was already called. Calling ack() on a message after calling retryAll() has no effect.`,
        );
      if (result.retries.has(this.id))
        return console.warn(
          `Received a call to ack() on message ${this.id} after retry() was already called. Calling ack() on a message after calling retry() has no effect.`,
        );
      result.explicitAcks.add(this.id);
    }
  }
  const m = metadata?.metrics ?? {};
  const batch = {
    queue,
    messages: incoming.map((x) => new Message(x)),
    metadata: {
      metrics: {
        backlogCount: m.backlogCount ?? 0,
        backlogBytes: m.backlogBytes ?? 0,
        // The epoch (an empty queue) is left out, as clearEpochSentinel does.
        oldestMessageTimestamp: m.oldestMessageTimestamp
          ? new Date(m.oldestMessageTimestamp)
          : undefined,
      },
    },
    retryAll(options?: unknown) {
      if (result.ackAll)
        return console.warn(
          "Received a call to retryAll() after ackAll() was already called. Calling retryAll() after calling ackAll() has no effect.",
        );
      result.retryBatch.retry = true;
      const delay = retryDelay(options);
      if (delay !== undefined) result.retryBatch.delaySeconds = delay;
    },
    ackAll() {
      if (result.retryBatch.retry)
        return console.warn(
          "Received a call to ackAll() after retryAll() was already called. Calling ackAll() after calling retryAll() has no effect.",
        );
      result.ackAll = true;
    },
  };
  const settle = (outcome: string): QueueResult => ({
    outcome,
    ackAll: result.ackAll,
    retryBatch: { ...result.retryBatch },
    explicitAcks: [...result.explicitAcks],
    retryMessages: [...result.retries].map(([msgId, delaySeconds]) =>
      delaySeconds === undefined ? { msgId } : { msgId, delaySeconds },
    ),
  });
  return { batch, settle };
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
    direct: (queue: string) => new WorkerdQueue(() => fetcher(queue), compat),
    /** Holds the producers' calls until `p` settles (a migration of older data). */
    waitFor: gate.waitFor,
  };
}
