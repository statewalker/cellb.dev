# Queues

The `queues` section of the wrangler file configures producer bindings (`env.<BINDING>.send()` and
`sendBatch()`) and consumers (the Worker's `queue()` handler). CellB runs workerd's own queue
service, as `workerd serve` does, so batching, retries, delays and dead-letter queues behave as on
`workerd serve`, and a queue stores what it stores, where it stores it.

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

## A queue is workerd serve's

CellB runs workerd's own queue service, `src/workerd/server/queues/queues.js`, vendored unchanged
in `vendor/workerd-services/queues.js` (`scripts/vendor-workerd-services.mjs`), and wires it as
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
one batch in flight each. A producer's `delivery_delay`, which `workerd serve` does not read, is
CellB's default delay for its sends.

This holds in both storage formats: celld's format keeps celld's layout for Durable Objects, D1
and R2, but Queues run workerd's service there too.

On a bucket several nodes share (a fleet node's, celld's fleet or workerd's cluster) the service
gets `CLUSTERED`, as `queues_services` gives it when workerd joins a cluster: each node is an
instance (its process id), each isolate picks shards by a random seed of its own, so each node's
producers send to shards their first send placed on that node, and those deliver to that node's
consumer; a shard answering from another node moves the pick on. Without a bucket (one process,
and the threads of `startProjectShards`) the seed is fixed, so every send goes to one shard, and a
restart sends to the same one. A node that is gone leaves its shards to the others: their alarms
fire on another node, which delivers what is left (`test/p539-queues-clustered.test.ts`).

Messages an older CellB kept pending in celld's layout (a cell `__Queue:<queue>`) move into the
service the first time the project opens, in either format, from a data directory, a bucket or an
LTX store, with their remaining delay; their attempt counts start afresh
(`src/bindings/celld-migration.ts`). Each message is sent through the service and leaves the old
cell once sent, in sets of up to 64, each set's deletion durable before the next is sent: a move
that stops goes on from the messages still there (a process that dies within a set may send it
again, so a message may be delivered twice, as queues deliver at least once). Messages that were
not pending (on their way to a dead-letter queue, or purged), whose body does not decode, or that
the service refuses (too large) stay in the old cell, named in a warning; once a move got through
every message the old cell is marked moved (`__cellb_moved`) and never moved again. On a bucket the
old cell (`cells/__Queue:<hex>/` in a celld fleet, the namespace `<script>-__Queue` in a workerd
cluster) is moved by its one owner, once, as a [KV namespace's](kv.md) is, and so is an LTX
store's: until a node knows the move is done its producers' calls wait, and while the move fails
they fail with the reason, a call 5 seconds later trying again.

## How it is checked

celld's `queues` example and CellB's `queues-api` and `queues-details` projects, on Node and in
Chromium, judged by `workerd serve`'s recordings (`conformance/golden-workerd-serve/`), their logs
too, in both storage formats (`test/p09-celld-conformance.test.ts` and
`e2e-browser/celld-projects.spec.ts` run them once more in celld's, and
`test/p73-workerd-serve-conformance.test.ts` runs them in celld's against `workerd serve`'s
recordings, transcripts only). `test/p08h-workerd-kv-queue-storage.test.ts` sends the same messages
on `workerd serve --data-dir` and on CellB and compares the shards' files, schemas and rows;
`test/p08g-workerd-kv-queue-bindings.test.ts` checks the binding and the consumer's messages (a
handler that throws, in both formats), `test/p08e-queue-concurrency.test.ts` `max_concurrency`,
and `test/p08i-celld-kv-queue-migration.test.ts` the move of celld-layout messages in each format;
`test/p08l-storage-format-choice.test.ts` and `e2e-browser/bucket-029.spec.ts` read the messages
CellB 0.29.0 left pending in a fleet's bucket, the LTX log of `startProjectShards`' threads, and a
browser's bucket and `ltx` directory.

## What breaks

The producer binding is workerd's (`src/workerd/api/queue.c++`, `src/bindings/queue-workerd.ts`)
in front of workerd's service, so it answers as `workerd serve`'s does:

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
- a queue no longer round-trips with celld through a bucket, since celld is deprecated: a celld
  node does not read workerd's layout, and CellB reads celld's only to move an older CellB's
  pending messages once (above), emptying celld's cell, which celld nodes then read empty.

In `queue()`, message ids are 32 hex digits and a `bytes` body is an `ArrayBuffer`, as workerd
serve's queue service hands them over.
