# KV

Each `kv_namespaces` entry gives the Worker an `env.<BINDING>` with the Workers KV API. CellB runs
workerd's own KV service, as `workerd serve` does, so values, limits and error messages match
`workerd serve`'s, and so does what a namespace stores and where.

```jsonc
{
  "name": "kv",
  "main": "index.js",
  "compatibility_date": "2026-01-01",
  "kv_namespaces": [
    {
      "binding": "VALUES",
      "id": "example-values"
    }
  ]
}
```

```js
export default {
  async fetch(request, env) {
    const key = new URL(request.url).pathname.slice(1);
    if (!key) return new Response("Use /KEY.", { status: 400 });

    if (request.method === "PUT") {
      await env.VALUES.put(key, request.body);
      return new Response(null, { status: 204 });
    }

    if (request.method === "DELETE") {
      await env.VALUES.delete(key);
      return new Response(null, { status: 204 });
    }

    const value = await env.VALUES.get(key);
    return value === null
      ? new Response("Not found.", { status: 404 })
      : new Response(value);
  },
};
```

This is celld's `kv` example ([conformance/celld-examples/kv](../../conformance/celld-examples/kv/index.js)), copied unchanged
and run by the conformance suite on Node and in Chromium.

## A namespace is workerd serve's

CellB runs workerd's own KV service, `src/workerd/server/kv/kv.js`, vendored unchanged in
`vendor/workerd-services/kv.js` (`scripts/vendor-workerd-services.mjs`), and wires it as `workerd
serve` does (cli/project.rs): the service's Durable Object class `KVNamespace` (uniqueKey
`KVNamespace`) holds one namespace per object, by `idFromName(<id, else the binding name>)`, and
values above 64 KiB are blobs in its `BLOBS`. So a Node data directory holds what `workerd
serve --data-dir` holds, in its format:

```
<data>/kv/KVNamespace/<object id>.sqlite   the namespace: tables entries, garbage, clock, _cf_METADATA
<data>/kv/KVNamespace/metadata.sqlite      workerd's alarm index (_cf_ALARM)
<data>/kv/blobs/<object id>/b/<random>     a large value, byte for byte
```

In a browser the databases keep the same paths in the OPFS pool and the blobs go to the host's
FilesApi. Limits and refusals are the service's and binding's: keys up to 512 bytes, values up to
25 MiB, metadata up to 1 KiB of its JSON's UTF-8. Metadata may hold any text: the binding sends it
to the service in a header, as the UTF-8 of its JSON, and the service stores that text, as on
`workerd serve`, whose headers carry any text so (a host's Headers hold one byte per character:
the binding keeps the text's UTF-8 there, as Worker code's own Headers do, `src/ws/fetch-text.ts`).

This holds in both storage formats: celld's format keeps celld's layout for Durable Objects, D1
and R2, but KV runs workerd's service there too.

On a bucket several nodes share (a fleet node's, celld's fleet or a workerd cluster, or a
browser's), the service is wired as a workerd cluster wires it (`cli/project.rs` `kv_services`
when it joins a cluster). `BLOBS` is a `bucket` service of path `kv` in the bucket
(`src/bindings/cluster-bucket.ts`), so a value over 64 KiB is an object of the bucket, its bytes as
they are, which every node reads, after the node that wrote it is gone too:

```
v1/services/kv/<object id>/b/<random>   in a workerd cluster's bucket, where workerd's cluster keeps it
services/kv/<object id>/b/<random>      in a celld fleet's bucket (a v1/ would read as workerd's layout)
```

`BLOB_CACHE` is the node's own files, `kv/blob-cache/` (in a Node fleet node's `data` directory,
else in its memory, at most 1 GiB, kv.js's limit; in a browser, in the project's files), and
`CLUSTERED` is true: as in a workerd cluster, each node keeps the rows it read (and the keys it
found missing) for the read's `cacheTtl` (60 s unless the call names one, at least 30), which its
own writes update and nothing else invalidates. So a node may answer a key as it was up to
`cacheTtl` seconds before another node changed it, as a workerd cluster's node does (Cloudflare's
KV is eventually consistent too), and `getWithMetadata()` then reports `cacheStatus: "HIT"`. A real workerd node and a CellB node
share one bucket's namespace and large values (`e2e/p11s-workerd-cluster-blobs.test.ts`). The
threads of `startProjectShards({ files })` keep the blobs in the files they share, below
`services/kv/`, and read every row from the namespace's object (one runtime per thread, no node
cache). So do a browser's shards and tabs on one LTX store (`bucket: { ltx }`): the blobs are
kept beside the cells, below `services/kv/` of the store's FilesApi, which every runtime over the
store reads through its store (`src/ltx/ltx-objects.ts`); the blobs a runtime of an earlier CellB
kept in its own files (`<name>-files-<shard>/kv/blobs/`, which no other shard read) move there
when it starts, each written where its key is free before it leaves (`src/bindings/disk-blobs.ts`).

Data an older CellB kept in celld's layout (a cell `__KvNamespace:<id>/0`, values over 1 MiB in
`files/kv-blobs/`) moves into the service the first time the project opens, in either format, from
a data directory, a bucket or an LTX store; the binding's calls wait for it
(`src/bindings/celld-migration.ts`). Each entry is written through the service and leaves the old
cell once written, in sets of up to 64, each set's deletion durable before the next is written: a
move that stops goes on from the entries still there, at the next open or at a call 5 seconds
later, and until it is done the binding's calls fail with the reason, never reading the namespace
half moved. Entries the service cannot take stay in the old cell, named in a warning, and the
others move: keys workerd refuses (`""`, `.`, `..`, over 512 bytes: CellB 0.30 took them), entries
the service refuses (metadata over 1024 bytes, a value over 25 MiB), and entries that cannot be
read as CellB kept them (metadata that does not parse, a value's file gone or cut short). Once a
move got through every entry the old cell is marked moved (`__cellb_moved`), so an entry that
stayed never comes back over what the Worker wrote since. An expiration less than 61 seconds away
is written as 61 seconds (workerd's minimum is 60), one after 2038 is kept, and an expired entry is
dropped.

On a bucket (a fleet node's, celld's fleet or a workerd cluster, or a browser's) the old cell is
an object of the bucket: `cells/__KvNamespace:<hex>/` in a celld fleet, the namespace
`<script>-__KvNamespace` in a workerd cluster, where CellB 0.30 kept it. Each node looks for it in
the bucket's listing, which creates nothing, and asks it through the runtime to move its data: its
one owner moves it inside the cell, once, and answers only when the move is durable. Until a node
has that answer its binding's calls wait; while the move fails (its owner cannot be reached, say)
they fail with the reason, and a call 5 seconds later tries again, so no node reads the namespace
half moved, or empty. Values over 64 KiB move with the rest, into the bucket's blobs. A value over
1 MiB that CellB 0.30 kept in the files of a Node fleet node, which were its memory, is gone
already: its entry stays in the old cell, named in the warning.

An LTX store's old cell moves the same way, found by the store's own listing: the LTX log the
threads of `startProjectShards({ files })` share (values over 64 KiB into the shared files' blobs)
and a browser's `ltx` directory, whose one runtime moves every value, those over 1 MiB from its
files directory.

## How it is checked

celld's `kv` example and CellB's `kv-values` and `kv-details` projects, on Node and in Chromium,
judged by `workerd serve`'s recordings (`conformance/golden-workerd-serve/`), in both storage
formats (`test/p09-celld-conformance.test.ts` and `e2e-browser/celld-projects.spec.ts` run them
once more in celld's, and `test/p73-workerd-serve-conformance.test.ts` runs `kv` and `kv-details`
in celld's against `workerd serve`'s recordings).
`test/p08h-workerd-kv-queue-storage.test.ts` runs the same requests on `workerd serve --data-dir`
and on CellB and compares what each stored: the same files at the same paths, the blobs byte for
byte, the databases' pragmas, schemas (in order, as SQLite keeps their text) and rows, metadata
beyond Latin-1 among them; and CellB reads what `workerd serve` stored as `workerd serve` does.
`test/p08g-workerd-kv-queue-bindings.test.ts` checks the binding's refusals and shapes, and
`test/p08i-celld-kv-queue-migration.test.ts` the move of celld-layout data in each format.
`test/p08l-storage-format-choice.test.ts` reads what CellB 0.29.0 left in a celld fleet's and a
workerd cluster's bucket (`test/fixtures/cellb-0.29/`), two nodes starting at once and an owner
that cannot be reached among them, and the LTX log of `startProjectShards`' threads;
`e2e-browser/bucket-029.spec.ts` does in a browser's OPFS bucket and `ltx` directory.
`test/p08n-kv-blobs-bucket.test.ts` checks where a bucket keeps the values over 64 KiB (one object
each, read by another node once their writer is gone, a value over 8 MiB, a node's blob cache) and
a node's cache of what it read.

## What breaks

The binding is workerd's (`src/workerd/api/kv.c++`, `src/bindings/kv-workerd.ts`) in front of
workerd's service, so it answers as `workerd serve`'s does:

- refusals read as workerd's: `TypeError: Key name cannot be empty.`, `"." is not allowed as a key
  name.`, `KV PUT failed: 414 UTF-8 encoded length of 513 exceeds key length limit of 512.`,
  `KV PUT failed: 413 Metadata length of … exceeds limit of 1024.`, `KV PUT failed: 400 Invalid
  expiration_ttl of 30. Expiration TTL must be at least 60.` (an absolute `expiration` must be at
  least 60 seconds ahead), `KV GET failed: 400 Invalid cache_ttl of 10. Cache TTL must be at least
  30.`, `KV GET failed: 400 Invalid key_count_limit of 1001. …`, `KV GET_BULK failed: 400 You can
  request a maximum of 100 keys`, and a bulk get takes only `"text"` and `"json"`;
- `getWithMetadata()` reports `cacheStatus: "MISS"` (workerd serve keeps no cache; on a bucket,
  `"HIT"` for a row the node kept, as on a workerd cluster), `list()` `cacheStatus: null`; list
  cursors are workerd's (base64 of the last key);
- a bulk get answers the Map workerd's binding builds from its service's JSON object, which leaves
  out keys that are array indices (`"7"`) and `__proto__`;
- `deleteBulk()` fails as on `workerd serve`, whose KV service does not serve it: `TypeError: The
  RPC receiver does not implement the method "delete".`;
- a namespace no longer round-trips with celld through a bucket, since celld is deprecated: a
  celld node does not read workerd's layout, and CellB reads celld's only to move an older
  CellB's data once (above), emptying celld's cell, which celld nodes then read empty.
