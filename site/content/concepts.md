---
title: How it works
description: CellB's one runtime core and its ports, the path of a request, what happens inside a cell, ownership per deployment and durability.
tags: [concepts]
---

CellB has one runtime core that does not know where it runs, plus a host adapter for each host.
The same core runs a cell in a tab, in a Node process, or as one node of a workerd cluster (or of a celld fleet, deprecated).

## One core, ports for what differs

The core reaches its host only through a small set of ports. Each host adapter supplies its own
implementation:

| Port | What it is | Implementations |
|---|---|---|
| `OpenCellSql` | A synchronous SQLite database per cell | `node:sqlite`, SQLite WASM on OPFS, SQLite WASM in memory |
| `CellStorage` | Durability, backup, ownership and R2 objects | `celldBucket`, `workerdBucket`, `filesApiLtxLog`, `filesApiChangeLog` |
| `Lease` | Per-cell ownership with an epoch and a "lost" signal | `celldBucket(…).ownership`, `workerdBucket(…).ownership` |
| `ObjectStore` | A bucket with conditional writes | S3 (`s3ObjectStore`), celld dev's SQLite store, memory, OPFS, IndexedDB |

The SQL port is synchronous on purpose: `ctx.storage.sql.exec()` returns rows at once, as on
Cloudflare, and both drivers are synchronous underneath.

## The path of a request

```txt
Request ─► runtime.fetch ─► Worker's fetch(req, env, ctx)
                                 │ env.COUNTER.getByName("a")
                                 ▼
                          stub ─┬─ local: the object's host ─► instance
                                ├─ another shard (HTTP over a MessagePort)
                                └─ the owner node (cells-http, celld's tunnel or workerd's cluster port)
```

## Inside a cell

- **Implicit transaction.** The first SQL statement opens a transaction, and it commits when the
  current turn of the event loop ends.
- **Input gate.** Events are queued, so a read-modify-write across storage awaits is safe.
- **Output gate.** A reply leaves only after the commit it depends on is durable.
- **Reset.** If a commit fails or the lease is lost, the object breaks, and the next call builds a
  fresh instance.

Here are fifty requests sent at once to one cell, in this tab. They all reach the same
`Counter`, which takes them one at a time: every answer is a different count, and the last one is
50.

```js cell echo
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { createCellRuntime, wasmMemoryOpener } from "@statewalker/cellb";
import * as worker from "../lib/demo/counter/project/src/index.ts";

const runtime = createCellRuntime({
  worker,
  durableObjects: { COUNTER: { className: "Counter" } },
  openSql: wasmMemoryOpener(await sqlite3InitModule()),
});
invalidation.then(() => runtime.close());

const t0 = performance.now();
const counts = await Promise.all(
  Array.from({ length: 50 }, () =>
    runtime.fetch(new Request("http://localhost/increment?name=shared", { method: "POST" })).then((r) => r.json()).then((j) => j.n),
  ),
);
display(html`<p>${counts.length} concurrent requests → ${new Set(counts).size} distinct counts,
  the highest ${Math.max(...counts)}, in ${Math.round(performance.now() - t0)} ms.</p>
  <pre>${counts.join(" ")}</pre>`);
```

## Ownership depends on the deployment

| Deployment | Unit owned | Mechanism |
|---|---|---|
| One process | nothing to share | none needed |
| A browser origin, sharded | a shard | one Web Lock per shard, held by one shard worker |
| A workerd cluster bucket (workerd, CellB, browsers) | an object | workerd's `leader.json` per object, a node lease per node, epochs and self-fencing |
| A celld fleet bucket (celld, CellB, browsers; deprecated) | a cell | celld's `own.json` per cell, a node lease per node, epochs and self-fencing |

## Durability

With a log (`celldBucket`'s LTX files, `workerdBucket`'s per-commit page batches, or
`filesApiLtxLog`) every acknowledged write is restorable: no acknowledged write is ever lost (RPO 0). The first commit of a generation is a snapshot, and later commits carry only the changed
pages. In a browser, SQLite WASM reports those pages through a hook on its database file. A
periodic backup alone is cheaper, but it can lose up to one interval of writes.

## Cells on LTX files in a browser

With `bucket: { ltx, node }`, a browser shard keeps each cell exactly as celld keeps it: a snapshot
and one LTX file per commit, in an OPFS directory. SQLite never holds the database. It reads pages
through a VFS from a store worker, with an LRU page cache and read-ahead, so a cell's memory is its
page cache, whatever its size. Each commit becomes one LTX file, written under a temporary name and
moved into place. The store compacts a cell into a new snapshot when its files grow, and holds a Web
Lock per cell, so only one tab or worker writes a cell at a time.

## Loaded Workers get a realm of their own

In Node, a Worker Loader binding always runs each loaded Worker in an isolate of its own: a worker
thread. In a browser it does so only when the host adapter gives an `isolateScript`, which the
browser's `loadProject` sets by default: each loaded Worker then gets a Dedicated Worker. Without
one (`browserProjectRuntime` and the shard functions, unless you pass it), loaded code runs in the
realm of the project's worker. In an isolate, plain values in its `env` are copied, and bindings
become stubs back to the parent. This is how a Worker runs plugin or agent-written code apart from
its own globals; the [Dynamic Workers](/services/dynamic-workers/) page has the details.

## Read more

- [Architecture](/architecture/)
- [Ownership and durability](/architecture/ownership-and-durability/)
- [Compatibility with celld](/compatibility/celld/)
- [Storage formats: celld's or workerd's](/compatibility/workerd-format/)
