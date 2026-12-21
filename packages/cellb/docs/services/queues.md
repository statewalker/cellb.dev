# Queues

The `queues` section of the wrangler file configures producer bindings (`env.<BINDING>.send()` and
`sendBatch()`) and consumers (the Worker's `queue()` handler). CellB answers as `workerd serve`
does: workerd's queue service protocol and bindings, so batching, retries, delays and dead-letter
queues behave as on `workerd serve`. What a queue stores depends on the storage format: in celld's
(the default) it is celld's own queue cell, whose pending messages cross between celld and CellB
through a fleet bucket; in workerd's it is what `workerd serve --data-dir` stores, where it stores
it.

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

## In celld's storage format, a queue is a cell

A queue is celld's own queue cell: celld's queue code from `harness.js`, vendored unchanged in
`vendor/celld/queues.js` (`scripts/vendor-celld.mjs`, Apache-2.0), with the seven policy
operations of `celld_logic::queue` ported to TypeScript (`src/bindings/celld-queues.ts`), in the
cell `__Queue:<queue>` (its key, `cells:v1:queue:__Queue`, does not depend on the script) with
celld's schema (`__queue_messages`, `__queue_stats`, `__queue_meta`, `__queue_transfer_receipts`).
The cell keeps the messages, leases batches on its alarm and moves exhausted messages to the
dead-letter queue, so a queue's pending messages, delayed ones too, continue on CellB after celld,
and back.

In front of the cell, CellB answers workerd's binding with workerd serve's queue service protocol
(queues.js's requests, limits and answers), hands each leased batch to `queue()` as workerd's
consumer batch (`queue.c++`) with workerd serve's metrics, and settles it as queues.js does: each
message is acked, or retried after its own delay, else the batch's, else the consumer's
`retry_delay`, and a handler that throws retries what it did not ack. Two things are celld's
engine's:

- celld's cell starts a batch that is not full a batch timeout after its first message became
  visible, a retried one too, where `workerd serve` starts it as soon as a retried message is due:
  CellB stores a retry visible one batch timeout early, so its batch starts when `workerd serve`'s
  would (a batch that falls due for other messages in that window takes it along);
- `max_concurrency` is celld's: up to that many batches at once, 250 when it is unset.

## In workerd's storage format, a queue is workerd serve's

With `CELLB_STORAGE_FORMAT=workerd` (or `format: "workerd"`), CellB runs workerd's own queue
service, `src/workerd/server/queues/queues.js`, vendored unchanged in
`vendor/workerd-services/queues.js` (`scripts/vendor-workerd-services.mjs`), and wires it as
`workerd serve` does (cli/project.rs): the service's Durable Object class `QueueShard` (uniqueKey
`QueueShard`) holds a queue's messages in shards named `<queue>#<n>`, `CONSUMERS` gives each
consumed queue's settings, and the shard's alarm delivers batches to the Worker's `queue()`. So a
Node data directory holds what `workerd serve --data-dir` holds, in its format:

```
<data>/queues/QueueShard/<object id>.sqlite   a shard: the table messages and its indexes
<data>/queues/QueueShard/metadata.sqlite      workerd's alarm index (_cf_ALARM)
```

In a browser the databases keep the same paths in the OPFS pool. `max_concurrency` is the
service's: unset, a shard has up to 8 batches in flight; set, a queue has at most that many shards,
one batch in flight each.

In workerd's storage format only, messages an older CellB kept pending in celld's layout (a cell
`__Queue:<queue>`) move into the service the first time the project opens, with their remaining
delay; their attempt counts start afresh, and messages on their way to a dead-letter queue stay in
the old cell (`src/bindings/celld-migration.ts`). In celld's format nothing moves: the cell is the
queue.

In both formats, a producer's `delivery_delay`, which `workerd serve` does not read, is CellB's
default delay for its sends.

## How it is checked

celld's `queues` example and CellB's `queues-api` and `queues-details` projects, on Node and in
Chromium; the last two are judged by `workerd serve`'s recordings
(`conformance/golden-workerd-serve/`), their logs too, in both storage formats
(`test/p09-celld-conformance.test.ts` and `e2e-browser/celld-projects.spec.ts` run them once more
in celld's, and `test/p73-workerd-serve-conformance.test.ts` runs `queues` too in celld's against
`workerd serve`'s recording).
`e2e/p11f-celld-one-bucket.test.ts` hands pending messages, delayed ones too, from celld to CellB
and back through one bucket. `test/p08h-workerd-kv-queue-storage.test.ts` sends the same messages
on `workerd serve --data-dir` and on CellB in workerd's format and compares the shards' files,
schemas and rows; `test/p08g-workerd-kv-queue-bindings.test.ts` checks the binding and the
consumer's messages (a handler that throws in both formats), `test/p08e-queue-concurrency.test.ts`
each format's `max_concurrency`, and `test/p08i-celld-kv-queue-migration.test.ts` the move of
celld-layout messages in workerd's format (and that nothing moves in celld's).

## What breaks

The producer binding is workerd's (`src/workerd/api/queue.c++`, `src/bindings/queue-workerd.ts`)
in front of workerd serve's queue service protocol, so it answers as `workerd serve`'s does, in
both storage formats:

- any `delaySeconds` is taken (negative ones make a message due at once; there is no maximum);
- refusals read as workerd's: `Queue send failed: Payload Too Large` (above 128 KB),
  `Queue sendBatch failed: Payload Too Large` (above 100 messages or 256 KB), `TypeError: Message body
  cannot be undefined`, `sendBatch() requires at least one message`, `Unsupported queue message
  content type: yaml`, `Content Type "text" requires a value of type string, but received: number`;
  from compatibility date 2026-03-12 (`queue_expose_error_codes`) a refusal reads
  `<cause> (<code>)`;
- a JSON body JSON cannot hold (a function) is sent as the text `undefined`, and a batch holding it
  then fails each delivery at once, as on workerd serve, until its attempts are spent;
- `send()` of `bytes` detaches the buffer it sends (only a view of a whole buffer, so Node's pooled
  `Buffer`s stay intact);
- in workerd's storage format, a queue does not move with a celld bucket: celld's queue cells are
  read once, into workerd's layout, and nothing is written back in celld's.

In `queue()`, message ids are 32 hex digits and a `bytes` body is an `ArrayBuffer`, as workerd
serve's queue service hands them over.
