import { serialize } from "../v8/serialize.js";
import { jsgInt } from "./kv-workerd.js";

/**
 * The Queue producer binding as `workerd serve` answers it: workerd's binding
 * (src/workerd/api/queue.c++) in front of workerd's own queue service
 * (src/workerd/server/queues/queues.js), whose refusals reach the Worker as
 * `Queue send failed: <statusText>`. Messages are still stored by celld's queue cell
 * (`vendor/celld/queues.js`, its `__queueSend`), so a queue's backlog stays celld's format.
 */

/** The queue cell's producer methods (celld's `__QueueCell`). */
export interface QueueCellStub {
  __queueSend(request: {
    entries: { body: Uint8Array; contentType: string; size: number; delaySeconds: number }[];
  }): Promise<QueueCellMetrics>;
  __queueMetrics(): Promise<QueueCellMetrics>;
}
interface QueueCellMetrics {
  backlogCount: number;
  backlogBytes: number;
  oldestMessageTimestamp?: number | null;
}

/** The compatibility flags of a project that change the binding. */
export interface QueueCompat {
  /** `queues_json_messages` (2024-03-18): JSON, not V8, when no content type is given. */
  jsonMessages: boolean;
  /** `queue_expose_error_codes` (2026-03-12): a refusal names its cause and code. */
  exposeErrorCodes: boolean;
}

export function queueCompat(date = "2024-03-18", flags: string[] = []): QueueCompat {
  const on = (enable: string, disable: string, since: string) =>
    flags.includes(enable) || (!flags.includes(disable) && date >= since);
  return {
    jsonMessages: on("queues_json_messages", "no_queues_json_messages", "2024-03-18"),
    exposeErrorCodes: on("queue_expose_error_codes", "no_queue_expose_error_codes", "2026-03-12"),
  };
}

// queues.js's limits (production's): 128 KB a message, 100 messages and 256 KB a batch.
const MAX_MESSAGE_BYTES = 128_000;
const MAX_BATCH_MESSAGES = 100;
const MAX_BATCH_BYTES = 256_000;

const encoder = new TextEncoder();

/** queue.c++'s validateContentType. */
function validateContentType(contentType: string): string {
  const lower = contentType.toLowerCase();
  if (lower === "text" || lower === "bytes" || lower === "json" || lower === "v8") return lower;
  throw new TypeError(`Unsupported queue message content type: ${contentType}`);
}

/** queue.c++'s serialize: a body as the bytes of `contentType`. */
function encode(body: unknown, contentType: string, detach: boolean): Uint8Array {
  switch (contentType) {
    case "text":
      if (typeof body !== "string")
        throw new TypeError(
          `Content Type "text" requires a value of type string, but received: ${typeof body}`,
        );
      return encoder.encode(body);
    case "bytes": {
      if (!ArrayBuffer.isView(body))
        throw new TypeError(
          `Content Type "bytes" requires a value of type ArrayBufferView, but received: ${typeof body}`,
        );
      const bytes = new Uint8Array(body.byteLength);
      bytes.set(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
      // send() detaches what it sends, as workerd does; only a view of its whole buffer, so a
      // host's pooled buffers (Node's Buffer) are never detached under others' views.
      const buffer = body.buffer as ArrayBuffer & { transfer?: () => ArrayBuffer };
      if (
        detach &&
        buffer instanceof ArrayBuffer &&
        typeof buffer.transfer === "function" &&
        body.byteOffset === 0 &&
        body.byteLength === buffer.byteLength
      )
        try {
          buffer.transfer();
        } catch {}
      return bytes;
    }
    case "json":
      // jsg's toJson: a value JSON.stringify drops (a function) is the text `undefined`.
      return encoder.encode(JSON.stringify(body) ?? "undefined");
    case "v8":
      return serialize(body);
    default:
      throw new TypeError(`Unsupported queue message content type: ${contentType}`);
  }
}

const metricsView = (m: QueueCellMetrics) => ({
  backlogCount: m.backlogCount,
  backlogBytes: m.backlogBytes,
  // The epoch (an empty queue) is left out, as the binding's clearEpochSentinel does.
  oldestMessageTimestamp: m.oldestMessageTimestamp ? new Date(m.oldestMessageTimestamp) : undefined,
});

/** The Queue producer binding, as workerd serve's. */
export class WorkerdQueue {
  readonly #stub: () => QueueCellStub;
  readonly #compat: QueueCompat;
  readonly #deliveryDelay: number;

  constructor(stub: () => QueueCellStub, compat: QueueCompat, deliveryDelay = 0) {
    this.#stub = stub;
    this.#compat = compat;
    this.#deliveryDelay = deliveryDelay;
  }

  #refused(method: "send" | "sendBatch") {
    // workerd serve's service sets no status text nor error headers: a 413's standard text.
    return new Error(
      this.#compat.exposeErrorCodes
        ? "Unknown Internal Error (15000)"
        : `Queue ${method} failed: Payload Too Large`,
    );
  }

  async send(body: unknown, options?: { contentType?: unknown; delaySeconds?: unknown }) {
    if (body === undefined) throw new TypeError("Message body cannot be undefined");
    let contentType: string | undefined;
    let delaySeconds = this.#deliveryDelay;
    if (options !== undefined && options !== null) {
      if (options.contentType !== undefined)
        contentType = validateContentType(String(options.contentType));
      if (options.delaySeconds !== undefined) delaySeconds = jsgInt(options.delaySeconds);
    }
    const type = contentType ?? (this.#compat.jsonMessages ? "json" : "v8");
    const bytes = encode(body, type, true);
    if (bytes.byteLength > MAX_MESSAGE_BYTES) throw this.#refused("send");
    const metrics = await this.#stub().__queueSend({
      entries: [{ body: bytes, contentType: type, size: bytes.byteLength, delaySeconds }],
    });
    return { metadata: { metrics: metricsView(metrics) } };
  }

  async sendBatch(messages: Iterable<unknown>, options?: { delaySeconds?: unknown }) {
    if (
      messages === null ||
      messages === undefined ||
      typeof (messages as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== "function"
    )
      throw new TypeError(
        "Failed to execute 'sendBatch' on 'WorkerQueue': parameter 1 is not of type 'Sequence'.",
      );
    const list = [...messages];
    if (list.length === 0) throw new TypeError("sendBatch() requires at least one message");
    const batchDelay =
      options?.delaySeconds !== undefined ? jsgInt(options.delaySeconds) : this.#deliveryDelay;
    const entries = list.map((m) => {
      if (m === null || (typeof m !== "object" && typeof m !== "function"))
        throw new TypeError(
          "Incorrect type: the provided value is not of type 'MessageSendRequest'.",
        );
      const message = m as { body?: unknown; contentType?: unknown; delaySeconds?: unknown };
      if (message.body === undefined) throw new TypeError("Message body cannot be undefined");
      const delaySeconds =
        message.delaySeconds !== undefined ? jsgInt(message.delaySeconds) : batchDelay;
      let type: string;
      let bytes: Uint8Array;
      if (message.contentType !== undefined) {
        const asked = String(message.contentType);
        type = validateContentType(asked);
        // sendBatch serializes with the type as written ("TEXT" passes the check, then fails).
        bytes = encode(message.body, asked, false);
      } else {
        type = this.#compat.jsonMessages ? "json" : "v8";
        bytes = encode(message.body, type, false);
      }
      return { body: bytes, contentType: type, size: bytes.byteLength, delaySeconds };
    });
    const total = entries.reduce((n, e) => n + e.size, 0);
    const largest = Math.max(0, ...entries.map((e) => e.size));
    if (
      entries.length > MAX_BATCH_MESSAGES ||
      largest > MAX_MESSAGE_BYTES ||
      total > MAX_BATCH_BYTES
    )
      throw this.#refused("sendBatch");
    const metrics = await this.#stub().__queueSend({ entries });
    return { metadata: { metrics: metricsView(metrics) } };
  }

  async metrics() {
    return metricsView(await this.#stub().__queueMetrics());
  }
}
