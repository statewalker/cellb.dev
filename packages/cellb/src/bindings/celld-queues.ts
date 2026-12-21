// @ts-expect-error — vendored JS (scripts/vendor-celld.mjs)
import { queueService } from "../../vendor/celld/queues.js";
import { deserialize, serialize } from "../v8/serialize.js";
import {
  type IncomingMessage,
  messageBatch,
  type QueueFetcher,
  type QueueResult,
  queueCompat,
  WorkerdQueue,
} from "./queue-workerd.js";
import type { QueueConsumerConfig } from "./workerd-services.js";

/**
 * Queues in celld's storage format, as celld stores them and as `workerd serve` answers them:
 *
 * - A queue is celld's own queue cell (harness.js's Queues section, vendored unchanged,
 *   Apache-2.0): the cell `__Queue:<queue>` of celld's fleet-wide namespace, with celld's tables
 *   (`__queue_messages`, `__queue_stats`, …), leases, alarms and dead-lettering, so a queue's
 *   pending messages move between celld and CellB with its cell.
 * - In front of it, workerd serve's queue service protocol (queues.js's `POST /message`,
 *   `POST /batch`, `GET /metrics`, its limits and answers) for workerd's producer binding
 *   (queue-workerd.ts), and workerd's consumer batch for the `queue()` handler, settled as
 *   workerd serve's queue service settles it.
 *
 * What the host supplies, as celld's engine does:
 * - `__queue_policy`: celld_logic::queue (Rust) ported below: every deadline and lease rule;
 * - `__queue_dispatch`: hands a leased batch to the consumer, then posts the settlement to the
 *   queue cell (`/__qSettle`), after the alarm that leased it;
 * - limits, consumer configuration, lease duration (celld's defaults).
 */

/** celld_logic::queue and queue_batching defaults (celld 0.6.3). */
export const CELLD_QUEUE_LIMITS = {
  maxMessageBytes: 128_000,
  maxBatchBytes: 256_000,
  maxBatchMessages: 100,
  producerGroupMs: 4,
  maxConcurrency: 250,
  maxDelaySeconds: 86_400,
  retentionMs: 4 * 24 * 60 * 60 * 1000,
  sweepBatchRows: 256,
};
/** admission wait (1 s) + handler budget (300 s) + operation deadline (15 s). */
const LEASE_DURATION_MS = 1_000 + 300_000 + 15_000;

// ---- celld_logic::queue, ported (logic/queue.rs, celld/queue_policy.rs) ----
type J = Record<string, any>;
const minDefined = (xs: (number | null | undefined)[]) => {
  const v = xs.filter((x): x is number => typeof x === "number");
  return v.length ? Math.min(...v) : null;
};
const retryAt = (now: number, explicit?: number | null, configured?: number | null) =>
  now + (explicit ?? configured ?? 0) * 1000;
const exhausted = (attempt: number, maxRetries: number) => attempt > maxRetries;

export function queuePolicy(request: J): unknown {
  switch (request.op) {
    case "rearm": {
      const d = minDefined([
        request.batchDeadline,
        request.earliestVisible,
        request.earliestLeaseExpiry,
        request.nextSweep,
      ]);
      return d === null ? null : Math.max(d, request.now);
    }
    case "capacity":
      return request.active < request.maximum;
    case "retries":
      return (request.entries as J[]).map((e) => ({
        at: retryAt(request.now, e.explicitSeconds, e.configuredSeconds),
        exhausted: exhausted(e.attempt, e.maxRetries),
      }));
    case "expiry":
      return (request.entries as J[]).map((e) => {
        const attempt = e.priorFailures + 1;
        const action = e.purgeOnSettle
          ? { kind: "delete-purged" }
          : exhausted(attempt, e.maxRetries)
            ? { kind: "exhausted" }
            : { kind: "retry", at: retryAt(request.now, null, e.configuredSeconds) };
        return { attempt, action };
      });
    case "batch": {
      const leases: J[] = [];
      const deletePurged: number[] = [];
      for (const row of request.rows as J[]) {
        const live = row.leasedUntil != null && row.leasedUntil > request.now;
        if (row.purgeOnSettle) {
          if (!live) deletePurged.push(row.seq);
          continue;
        }
        if (leases.length >= request.maxBatchSize || row.visibleAt > request.now || live) continue;
        leases.push({
          seq: row.seq,
          generation: (BigInt(row.leaseGeneration) + 1n).toString(),
          reclaimed: row.leasedUntil != null,
        });
      }
      return { leases, deletePurged };
    }
    case "settlement": {
      const current = request.current as J[];
      const submitted = request.submitted as J[];
      if (!current.length || current.length !== submitted.length) return false;
      if (current.some((m, i) => current.slice(0, i).some((p) => p.messageId === m.messageId)))
        return false;
      const matched = current.map(() => false);
      for (const s of submitted) {
        const i = current.findIndex(
          (c, j) =>
            !matched[j] &&
            c.messageId === s.messageId &&
            c.seq === s.seq &&
            c.generation === s.generation,
        );
        if (i < 0) return false;
        matched[i] = true;
      }
      return true;
    }
    case "purge": {
      const del: string[] = [];
      const mark: string[] = [];
      for (const row of request.rows as J[])
        (row.leaseIdPresent && row.leasedUntil != null && row.leasedUntil > request.now
          ? mark
          : del
        ).push(row.seq);
      return { delete: del, markForSettle: mark };
    }
    default:
      throw new Error(`unknown Queue policy operation ${JSON.stringify(request.op)}`);
  }
}

const b64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const decoder = new TextDecoder();

/** The counts celld's queue cell answers a send and `metrics()` with. */
interface CellMetrics {
  backlogCount: number;
  backlogBytes: number;
  oldestMessageTimestamp?: number | null;
}

/** A message as the queue cell stores it (celld's producer entry). */
interface Entry {
  body: Uint8Array;
  contentType: string;
  size: number;
  delaySeconds: number;
}

/** celld's queue cell (`__QueueCell`), as its producer binding and the host call it. */
interface QueueCell {
  __queueSend(request: { entries: Entry[] }): Promise<CellMetrics>;
  __queueMetrics(): Promise<CellMetrics>;
  fetch(request: Request): Promise<Response>;
}

/** The namespace of `__Queue` cells (celld's fleet-wide namespace). */
interface QueueCells {
  getByName(name: string): QueueCell;
}

/** A batch the queue cell leased, as it hands it to `__queue_dispatch`. */
interface LeasedBatch {
  leaseId: string;
  leases: unknown[];
  messages: {
    id: string;
    timestampMs: number;
    bodyBase64: string;
    contentType: string;
    attempts: number;
  }[];
}

// queues.js's limits (production's): 128 KB a message, 100 messages and 256 KB a batch.
const MAX_MESSAGE_BYTES = 128_000;
const MAX_BATCH_MESSAGES = 100;
const MAX_BATCH_BYTES = 256_000;

/**
 * workerd serve's queue service (queues.js's fetch handler and its shard's producer protocol,
 * `QueueShard.call`), its messages stored in celld's queue cell: a request of the binding,
 * answered with the status and JSON workerd serve's service answers it with.
 */
async function serveQueue(cell: QueueCell, request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === "/dead") return new Response("Not Found", { status: 404 });
  const body = request.method === "POST" ? new Uint8Array(await request.arrayBuffer()) : null;
  const format = request.headers.get("X-Msg-Fmt") ?? "v8";
  const delay = Number(request.headers.get("X-Msg-Delay-Secs") ?? 0);
  const reply = (status: number, res: unknown) => new Response(JSON.stringify(res), { status });
  let entries: Entry[] | undefined;
  if (pathname === "/message") {
    const bytes = body ?? new Uint8Array();
    if (bytes.byteLength > MAX_MESSAGE_BYTES)
      return reply(413, `message length of ${bytes.byteLength} bytes exceeds limit`);
    entries = [{ body: bytes, contentType: format, size: bytes.byteLength, delaySeconds: delay }];
  } else if (pathname === "/batch") {
    const messages = JSON.parse(decoder.decode(body ?? new Uint8Array())).messages as {
      body: string;
      contentType?: string;
      delaySecs?: number;
    }[];
    const bodies = messages.map((m) => unb64(m.body));
    const total = bodies.reduce((n, b) => n + b.byteLength, 0);
    const largest = Math.max(0, ...bodies.map((b) => b.byteLength));
    const error =
      messages.length > MAX_BATCH_MESSAGES
        ? `batch message count of ${messages.length}`
        : largest > MAX_MESSAGE_BYTES
          ? `message in batch of ${largest} bytes`
          : total > MAX_BATCH_BYTES
            ? `batch size of ${total} bytes`
            : null;
    if (error) return reply(413, `${error} exceeds limit`);
    entries = messages.map((m, i) => ({
      body: bodies[i],
      contentType: m.contentType ?? "v8",
      size: bodies[i].byteLength,
      delaySeconds: m.delaySecs ?? delay,
    }));
  } else if (pathname !== "/metrics") return reply(404, "Not Found");
  const m = entries ? await cell.__queueSend({ entries }) : await cell.__queueMetrics();
  const metrics = {
    backlogCount: m.backlogCount,
    backlogBytes: m.backlogBytes,
    oldestMessageTimestamp: m.oldestMessageTimestamp ?? 0,
  };
  return reply(200, entries ? { metadata: { metrics } } : metrics);
}

/**
 * A leased message as queues.js's `#deliver` hands it to `queue()`: its id 32 hex digits (celld's
 * UUID without its dashes), its body decoded by its content type (V8's left serialized). A JSON
 * body that does not parse throws, failing the batch's delivery.
 */
function incoming(m: LeasedBatch["messages"][number]): IncomingMessage {
  const body = unb64(m.bodyBase64);
  const msg: IncomingMessage = {
    id: m.id.replaceAll("-", ""),
    timestamp: new Date(m.timestampMs),
    attempts: m.attempts,
  };
  if (m.contentType === "text") msg.body = decoder.decode(body);
  else if (m.contentType === "json") msg.body = JSON.parse(decoder.decode(body));
  else if (m.contentType === "bytes") msg.body = body.buffer;
  else msg.serializedBody = body;
  return msg;
}

export function celldQueues(opts: {
  consumers: QueueConsumerConfig[];
  /** Runs the Worker's `queue(batch)` handler; it throws when the handler does. */
  runConsumer: (batch: unknown) => Promise<void>;
  /** Wrangler `compatibility_date` decides the default content type (json from 2024-03-18). */
  compatibilityDate?: string;
  /** Wrangler `compatibility_flags` (`queues_json_messages`, `queue_expose_error_codes`, …). */
  compatibilityFlags?: string[];
}) {
  const consumers: Record<string, J> = {};
  for (const c of opts.consumers)
    consumers[c.queue] = {
      script: "default",
      maxBatchSize: c.max_batch_size ?? 10,
      maxBatchTimeoutMs: (c.max_batch_timeout ?? 5) * 1000,
      maxRetries: c.max_retries ?? 3,
      ...(c.dead_letter_queue ? { deadLetterQueue: c.dead_letter_queue } : {}),
      ...(c.max_concurrency !== undefined ? { maxConcurrency: c.max_concurrency } : {}),
      ...(c.retry_delay !== undefined ? { retryDelaySeconds: c.retry_delay } : {}),
    };
  // SHARD: the namespace of `__Queue` cells, once the host has it.
  const env: { SHARD?: unknown } = {};
  const cellOf = (queue: string) => (env.SHARD as QueueCells).getByName(queue);
  const cell = {
    queueLimits: CELLD_QUEUE_LIMITS,
    queueConsumers: consumers,
    queueLeaseDurationMs: LEASE_DURATION_MS,
    compat: { queueJsonMessages: (opts.compatibilityDate ?? "2024-03-18") >= "2024-03-18" },
    makeNamespace: () => env.SHARD,
  };
  const compat = queueCompat(opts.compatibilityDate, opts.compatibilityFlags);

  /**
   * Settles each message of a leased batch as workerd serve's queue service does (queues.js's
   * `#deliver`): acked, or retried after the message's delay, else the batch's, else the
   * consumer's `retry_delay`. The cell is told each decision (an ack or a retry and its delay),
   * so its own rules for an ack-all or a batch retry do not apply. celld's cell starts a batch
   * that is not full a batch timeout after its first message is visible again, a retried message
   * too; workerd serve's starts it when a retried message is, so a retry is stored visible a
   * batch timeout earlier.
   */
  const settlement = (queue: string, batch: LeasedBatch, result: QueueResult | undefined) => {
    const consumer = consumers[queue];
    const acks = new Set(result?.explicitAcks);
    const retries = new Map((result?.retryMessages ?? []).map((m) => [m.msgId, m.delaySeconds]));
    // Without a result the batch was not delivered: every message is retried at once.
    const retryAll = !result || result.retryBatch.retry || result.outcome !== "ok";
    const explicitAcks: string[] = [];
    const retryMessages: { msgId: string; delaySeconds: number }[] = [];
    for (const m of batch.messages) {
      const id = m.id.replaceAll("-", "");
      const retry = !acks.has(id) && (retries.has(id) || (retryAll && !result?.ackAll));
      if (!retry) {
        explicitAcks.push(m.id);
        continue;
      }
      const delay = result
        ? (retries.get(id) ?? result.retryBatch.delaySeconds ?? consumer?.retryDelaySeconds ?? 0)
        : 0;
      retryMessages.push({
        msgId: m.id,
        delaySeconds: delay - (consumer?.maxBatchTimeoutMs ?? 0) / 1000,
      });
    }
    return {
      leaseId: batch.leaseId,
      leases: batch.leases,
      outcome: result?.outcome ?? "exception",
      ackAll: false,
      retryBatch: { retry: false },
      explicitAcks,
      retryMessages,
    };
  };

  /** Hands a leased batch to `queue()`, then settles it (celld: the consumer's own event). */
  const deliver = async (queue: string, batchJson: string) => {
    const batch = JSON.parse(batchJson) as LeasedBatch;
    let result: QueueResult | undefined;
    try {
      const messages = batch.messages.map(incoming);
      // The batch's metrics as workerd serve's give them: the whole queue's, leased messages too.
      const metrics = await cellOf(queue).__queueMetrics();
      const { batch: event, settle } = messageBatch(queue, messages, {
        metrics: {
          backlogCount: metrics.backlogCount,
          backlogBytes: metrics.backlogBytes,
          oldestMessageTimestamp: metrics.oldestMessageTimestamp ?? 0,
        },
      });
      try {
        await opts.runConsumer(event);
        result = settle("ok");
      } catch (e) {
        console.error(e);
        result = settle("exception");
      }
    } catch (e) {
      // A batch that cannot be handed over (a body that does not decode) is a failed attempt,
      // visible again at once (queues.js's `#start`).
      console.error(`queue "${queue}": delivery failed: ${e}`);
    }
    // celld: a refused settlement leaves the lease to expire (and the messages to retry).
    await cellOf(queue).fetch(
      new Request("https://queue.celld.internal/__qSettle", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(settlement(queue, batch, result)),
      }),
    );
  };
  const service = queueService({
    __cell: cell,
    __queue_policy: (json: string) => JSON.stringify(queuePolicy(JSON.parse(json))),
    // The cell awaits only the hand-off; the consumer runs after its alarm (celld: separate event).
    __queue_dispatch: async (_script: string, queue: string, batchJson: string) => {
      const work = new Promise((r) => setTimeout(r, 0)).then(() => deliver(queue, batchJson));
      void work.catch((e) => console.error("Queue delivery failed:", e));
    },
    // celld: set the alarm and wait for its wake entry. Here the wake entry is published with
    // the commit (output gate), so setting the alarm is all; the cell passes its storage's
    // `_scope`, which the wrapper class below points at the storage itself.
    __queue_alarm_set_wait: (storage: { setAlarm(at: number): Promise<void> }, at: number) =>
      storage.setAlarm(at),
    __sc_encode: serialize,
    __sc_decode: deserialize,
    __cellSweepBatch: (
      storage: any,
      select: (n: number) => unknown[],
      reclaim: (row: unknown) => void,
      limit: number,
    ) => {
      let processed = 0;
      storage.transactionSync(() => {
        const rows = select(limit);
        if (rows.length > limit) throw new Error("a cell sweep exceeded its row bound");
        for (const row of rows) {
          reclaim(row);
          processed++;
        }
      });
      return processed;
    },
    // celld's own consumer batch (harness.js's __dispatchEntrypointQueue) is not used: the
    // handler gets workerd's (deliver, above).
    __dispatchEntrypointMethodInCurrentEvent: async (
      _name: string,
      _method: string,
      batch: unknown,
    ) => opts.runConsumer(batch),
    btoa: (bytes: Uint8Array) => b64(bytes),
  }) as { QueueCell: unknown };
  const Base = service.QueueCell as new (ctx: any, env: any) => object;
  class QueueCell extends Base {
    constructor(ctx: any, env: any) {
      Object.defineProperty(ctx.storage, "_scope", { value: ctx.storage, configurable: true });
      super(ctx, env);
    }
  }
  const fetcher = (queue: string): QueueFetcher => ({
    fetch: (request) => serveQueue(cellOf(queue), request),
  });
  return {
    QueueCell,
    env,
    /**
     * A producer binding of `queue`, as workerd serve's (queue-workerd.ts), writing to celld's
     * queue cell (celld: cell name = queue name).
     */
    producer: (queue: string, deliveryDelay?: number) =>
      new WorkerdQueue(() => fetcher(queue), compat, deliveryDelay),
  };
}
