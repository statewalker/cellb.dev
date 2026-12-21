# Queues

The `queues` section of the wrangler file configures producer bindings (`env.<BINDING>.send()` and
`sendBatch()`) and consumers (the Worker's `queue()` handler). CellB runs celld's own queue code,
vendored unchanged. celld's queue policy is written in Rust (`celld_logic::queue`), and CellB has a
TypeScript port of it, so batching, retries, delays and dead-letter queues behave as on celld.

```jsonc
{
  "name": "queues",
  "main": "index.js",
  "compatibility_date": "2026-01-01",
  "queues": {
    "producers": [{ "binding": "JOBS", "queue": "example-jobs" }],
    "consumers": [
      {
        "queue": "example-jobs",
        "max_batch_size": 10,
        "max_batch_timeout": 5,
        "max_retries": 2,
        "dead_letter_queue": "example-jobs-dead-letter"
      },
      { "queue": "example-jobs-dead-letter" }
    ]
  }
}
```

```js
export default {
  async fetch(request, env) {
    const job = {
      path: new URL(request.url).pathname,
      createdAt: new Date().toISOString(),
    };
    await env.JOBS.send(job);
    return Response.json({ queued: job });
  },

  async queue(batch) {
    for (const message of batch.messages) {
      if (batch.queue === "example-jobs-dead-letter") {
        console.log("dead job", message.body);
        message.ack();
        continue;
      }

      if (message.body.path.endsWith("/fail")) {
        console.log("retrying job", message.body, message.attempts);
        message.retry({ delaySeconds: 1 });
        continue;
      }

      console.log("processing job", message.body);
      message.ack();
    }
  },
};
```

This is celld's `queues` example ([conformance/celld-examples/queues](../../conformance/celld-examples/queues/index.js)), copied
unchanged and run by the conformance suite on Node and in Chromium. A request to `…/fail` is retried
twice and then lands in the dead-letter queue.

## A queue is a cell, and its messages move with it

A queue lives in a cell `__Queue:<id>` with celld's schema (`__queue_messages`, `__queue_stats`,
`__queue_meta`, `__queue_transfer_receipts`), so pending messages move between celld and CellB
with the cell. The queue cell's alarm leases a batch, then the runtime instance runs the consumer's `queue()`
with celld's batch object and posts the outcome back to the queue cell. `max_concurrency` defaults
to celld's ceiling, 250.

## How it is checked

celld's `queues` example and CellB's `queues-api` and `queues-details` projects, on Node and in
Chromium; the last two are judged by `workerd serve`'s recordings
(`conformance/golden-workerd-serve/`), and `test/p08g-workerd-kv-queue-bindings.test.ts` checks the
binding and the consumer's messages. `e2e/p11f-celld-one-bucket.test.ts` moves a queue's data from celld to CellB and back.

## What breaks

The producer binding answers as `workerd serve`'s does (workerd's binding in front of its own
queue service, `src/workerd/server/queues/queues.js`), writing to celld's queue cell
(`src/bindings/queue-workerd.ts`):

- any `delaySeconds` is taken (negative ones make a message due at once; there is no maximum);
- refusals read as workerd's: `Queue send failed: Payload Too Large` (above 128 KB),
  `Queue sendBatch failed: Payload Too Large` (above 100 messages or 256 KB), `TypeError: Message body
  cannot be undefined`, `sendBatch() requires at least one message`, `Unsupported queue message
  content type: yaml`, `Content Type "text" requires a value of type string, but received: number`;
  from compatibility date 2026-03-12 (`queue_expose_error_codes`) a refusal reads `Unknown Internal
  Error (15000)`, as workerd serve's service names no cause;
- a JSON body JSON cannot hold (a function) is sent as the text `undefined`, and a batch holding it
  then fails each delivery at once, as on workerd serve, until its attempts are spent;
- `send()` of `bytes` detaches the buffer it sends (only a view of a whole buffer, so Node's pooled
  `Buffer`s stay intact).

In `queue()`, message ids are 32 hex digits and a `bytes` body is an `ArrayBuffer`, as workerd
serve's queue service hands them over. celld's UUIDs stay what the queue cell stores.
