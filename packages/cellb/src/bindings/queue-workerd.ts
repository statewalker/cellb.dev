import { resourceType } from "../core/resource-type.js";
import { enhancedErrorSerialization } from "../project/compat-flags.js";
import { deserialize, serialize } from "../v8/serialize.js";
import { jsgInt, statusTextOf } from "./kv-workerd.js";

/**
 * The Queue producer binding as workerd's (src/workerd/api/queue.c++): the requests it makes to
 * its service (`POST /message` with `X-Msg-Fmt` and `X-Msg-Delay-Secs`, `POST /batch` with the
 * bodies in base64, `GET /metrics`), with only the checks the binding itself makes; the service,
 * workerd serve's own (`vendor/workerd-services/queues.js`), refuses what is too large and stores
 * the messages. A refusal reaches the Worker as `Queue send failed: <statusText>`, or
 * `<cause> (<code>)` under `queue_expose_error_codes`. Below it, the consumer's side
 * (queue.c++'s QueueEvent): the batch a `queue()` handler receives.
 */

/** A service the binding sends its requests to (workerd's subrequest channel). */
export interface QueueFetcher {
  fetch(request: Request): Promise<Response>;
}
interface QueueMetrics {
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
  /** `enhanced_error_serialization` (2026-04-21): how a V8 body writes its errors. */
  enhancedErrors?: boolean;
}

export function queueCompat(date = "2024-03-18", flags: string[] = []): QueueCompat {
  const on = (enable: string, disable: string, since: string) =>
    flags.includes(enable) || (!flags.includes(disable) && date >= since);
  return {
    jsonMessages: on("queues_json_messages", "no_queues_json_messages", "2024-03-18"),
    exposeErrorCodes: on("queue_expose_error_codes", "no_queue_expose_error_codes", "2026-03-12"),
    enhancedErrors: enhancedErrorSerialization({
      compatibility_date: date,
      compatibility_flags: flags,
    }),
  };
}

const encoder = new TextEncoder();

/** queue.c++'s validateContentType. */
function validateContentType(contentType: string): string {
  const lower = contentType.toLowerCase();
  if (lower === "text" || lower === "bytes" || lower === "json" || lower === "v8") return lower;
  throw new TypeError(`Unsupported queue message content type: ${contentType}`);
}

/** queue.c++'s serialize: a body as the bytes of `contentType`. */
function encode(
  body: unknown,
  contentType: string,
  detach: boolean,
  enhancedErrors = false,
): Uint8Array {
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
      return serialize(body, undefined, { enhancedErrors });
    default:
      throw new TypeError(`Unsupported queue message content type: ${contentType}`);
  }
}

const metricsView = (m: QueueMetrics) => ({
  backlogCount: m.backlogCount,
  backlogBytes: m.backlogBytes,
  // The epoch (an empty queue) is left out, as the binding's clearEpochSentinel does.
  oldestMessageTimestamp: m.oldestMessageTimestamp ? new Date(m.oldestMessageTimestamp) : undefined,
});

const b64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

/** The Queue producer binding, as workerd's. */
export class WorkerdQueue {
  readonly #service: () => QueueFetcher;
  readonly #compat: QueueCompat;
  readonly #deliveryDelay: number | undefined;

  /**
   * `deliveryDelay`: wrangler's `delivery_delay` of the producer, which workerd serve does not
   * read; CellB sends it as the delay of a message that names none.
   */
  constructor(service: () => QueueFetcher, compat: QueueCompat, deliveryDelay?: number) {
    this.#service = service;
    this.#compat = compat;
    this.#deliveryDelay = deliveryDelay || undefined;
  }

  /** The service's answer, refused as the binding refuses it. */
  async #answer(method: "send" | "sendBatch" | "metrics", r: Response): Promise<unknown> {
    if (r.status !== 200) {
      await r.body?.cancel();
      if (this.#compat.exposeErrorCodes || method === "metrics") {
        const cause = r.headers.get("CF-Queues-Error-Cause") ?? "Unknown Internal Error";
        const code = r.headers.get("CF-Queues-Error-Code") ?? "15000";
        throw new Error(`${cause} (${code})`);
      }
      throw new Error(`Queue ${method} failed: ${statusTextOf(r)}`);
    }
    const text = await r.text();
    try {
      return JSON.parse(text);
    } catch {
      const what = method === "metrics" ? "metrics" : "send";
      throw new Error(`Failed to parse queue ${what} response${text}`);
    }
  }

  async send(body: unknown, options?: { contentType?: unknown; delaySeconds?: unknown }) {
    if (body === undefined) throw new TypeError("Message body cannot be undefined");
    const headers = new Headers({ "content-type": "application/octet-stream" });
    let contentType: string | undefined;
    let delaySeconds = this.#deliveryDelay;
    if (options !== undefined && options !== null) {
      if (options.contentType !== undefined) {
        contentType = validateContentType(String(options.contentType));
        headers.append("X-Msg-Fmt", contentType);
      }
      if (options.delaySeconds !== undefined) delaySeconds = jsgInt(options.delaySeconds);
    }
    if (delaySeconds !== undefined) headers.append("X-Msg-Delay-Secs", String(delaySeconds));
    let type = contentType;
    if (type === undefined && this.#compat.jsonMessages) {
      type = "json";
      headers.append("X-Msg-Fmt", "json");
    }
    const bytes = encode(body, type ?? "v8", true, this.#compat.enhancedErrors);
    const r = await this.#service().fetch(
      new Request("https://fake-host/message", {
        method: "POST",
        headers,
        body: bytes as BodyInit,
      }),
    );
    const sent = (await this.#answer("send", r)) as { metadata: { metrics: QueueMetrics } };
    return { metadata: { metrics: metricsView(sent.metadata.metrics) } };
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
    let total = 0;
    let largest = 0;
    // queue.c++ writes the JSON by hand: `"delaySecs": <n>` with its space.
    const parts = list.map((m) => {
      if (m === null || (typeof m !== "object" && typeof m !== "function"))
        throw new TypeError(
          "Incorrect type: the provided value is not of type 'MessageSendRequest'.",
        );
      const message = m as { body?: unknown; contentType?: unknown; delaySeconds?: unknown };
      if (message.body === undefined) throw new TypeError("Message body cannot be undefined");
      const delaySeconds =
        message.delaySeconds !== undefined ? jsgInt(message.delaySeconds) : undefined;
      let type: string | undefined;
      let bytes: Uint8Array;
      if (message.contentType !== undefined) {
        const asked = String(message.contentType);
        type = validateContentType(asked);
        // sendBatch serializes with the type as written ("TEXT" passes the check, then fails).
        bytes = encode(message.body, asked, false, this.#compat.enhancedErrors);
      } else if (this.#compat.jsonMessages) {
        type = "json";
        bytes = encode(message.body, type, false, this.#compat.enhancedErrors);
      } else bytes = encode(message.body, "v8", false, this.#compat.enhancedErrors);
      total += bytes.byteLength;
      largest = Math.max(largest, bytes.byteLength);
      return (
        `{"body":"${b64(bytes)}"` +
        (type !== undefined ? `,"contentType":"${type}"` : "") +
        (delaySeconds !== undefined ? `,"delaySecs": ${delaySeconds}` : "") +
        "}"
      );
    });
    const headers = new Headers({
      "CF-Queue-Batch-Count": String(list.length),
      "CF-Queue-Batch-Bytes": String(total),
      "CF-Queue-Largest-Msg": String(largest),
      "content-type": "application/json",
    });
    if (batchDelay !== undefined) headers.set("X-Msg-Delay-Secs", String(batchDelay));
    const r = await this.#service().fetch(
      new Request("https://fake-host/batch", {
        method: "POST",
        headers,
        body: `{"messages":[${parts.join(",")}]}`,
      }),
    );
    const sent = (await this.#answer("sendBatch", r)) as { metadata: { metrics: QueueMetrics } };
    return { metadata: { metrics: metricsView(sent.metadata.metrics) } };
  }

  async metrics() {
    const r = await this.#service().fetch(new Request("https://fake-host/metrics"));
    return metricsView((await this.#answer("metrics", r)) as QueueMetrics);
  }
}
// Worker code reads it as workerd's `WorkerQueue` (api/queue.h): `[object WorkerQueue]`.
resourceType(WorkerdQueue, "WorkerQueue");

// ---- The consumer's side ---------------------------------------------------------------

/** A message as the queue service hands it to the consumer's `queue()` (queues.js's `#deliver`). */
export interface IncomingMessage {
  id: string;
  timestamp: Date;
  attempts: number;
  body?: unknown;
  serializedBody?: Uint8Array;
}

/** What `queue()` answers, as workerd's Fetcher.queue() returns it (queue.c++'s QueueEventResult). */
export interface QueueResult {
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
export function messageBatch(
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
  /** The result the service settles the batch by: the handler's outcome and what it called. */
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
