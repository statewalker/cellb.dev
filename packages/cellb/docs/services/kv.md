# KV

Each `kv_namespaces` entry gives the Worker an `env.<BINDING>` with the Workers KV API. CellB runs
workerd's own KV service and binding, as `workerd serve` does, so values, limits and error messages
match `workerd serve`'s. What a namespace stores depends on the storage format: in celld's (the
default) it is celld's own namespace cell, which crosses between celld and CellB through a fleet
bucket; in workerd's it is what `workerd serve --data-dir` stores, where it stores it.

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

## The service in front

CellB runs workerd's own KV service, `src/workerd/server/kv/kv.js`, vendored unchanged in
`vendor/workerd-services/kv.js` (`scripts/vendor-workerd-services.mjs`), behind workerd's binding
(`src/workerd/api/kv.c++`, `src/bindings/kv-workerd.ts`), in both storage formats. Its requests,
checks and answers are the same whichever format keeps the namespace.

## In celld's storage format, a namespace is a cell

A namespace is celld's own namespace cell: celld's `services/kv.js`, vendored in
`vendor/celld/kv.js` (`scripts/vendor-celld.mjs`, Apache-2.0) unchanged apart from an added
export, in the cell `__KvNamespace:<id>/0` (table `__kv`). Its key does not depend on the script
(`cells:v1:kv:__KvNamespace`), so every project in a fleet that names the same namespace id reads
the same data, as on celld. Values above 1 MiB are kept outside the cell in the host's FilesApi
(on celld, the fleet bucket) through celld's own prepare / put / get / sweep protocol, at
`kv-blobs/<cell id>/<digest>-<uuid>` (on Node, `<data>/files/kv-blobs/`). So a namespace celld
0.6.3 wrote continues on CellB, and back. CellB gives workerd serve's service the cell in place of
its own namespace object (`src/bindings/celld-kv.ts`): what the service reads, writes, lists and
removes, the cell does.

## In workerd's storage format, a namespace is workerd serve's

With `CELLB_STORAGE_FORMAT=workerd` (or `format: "workerd"`), CellB wires the service as `workerd
serve` does (cli/project.rs): the service's Durable Object class `KVNamespace` (uniqueKey
`KVNamespace`) holds one namespace per object, by `idFromName(<id, else the binding name>)`, and
values above 64 KiB are blobs on its `BLOBS` disk. So a Node data directory holds what `workerd
serve --data-dir` holds, in its format:

```
<data>/kv/KVNamespace/<object id>.sqlite   the namespace: tables entries, garbage, clock, _cf_METADATA
<data>/kv/KVNamespace/metadata.sqlite      workerd's alarm index (_cf_ALARM)
<data>/kv/blobs/<object id>/b/<random>     a large value, byte for byte
```

In a browser the databases keep the same paths in the OPFS pool and the blobs go to the host's
FilesApi.

In workerd's storage format only, data an older CellB kept in celld's layout (a cell
`__KvNamespace:<id>/0`, large values in `files/kv-blobs/`) moves into the service the first time
the project opens; the binding's calls wait for it (`src/bindings/celld-migration.ts`). An
expiration less than 60 seconds away is written with 60 seconds, workerd's minimum. In celld's
format nothing moves: the cell is the namespace.

Limits and refusals are the service's and binding's in both formats: keys up to 512 bytes, values
up to 25 MiB, metadata up to 1 KiB (celld's own limits are the same).

## How it is checked

celld's `kv` example and CellB's `kv-values` and `kv-details` projects, on Node and in Chromium;
`kv-details` is judged by `workerd serve`'s recording (`conformance/golden-workerd-serve/`), in
both storage formats (`test/p09-celld-conformance.test.ts` and `e2e-browser/celld-projects.spec.ts`
run it once more in celld's, and `test/p73-workerd-serve-conformance.test.ts` runs `kv` and
`kv-details` in celld's against `workerd serve`'s recordings).
`e2e/p11f-celld-one-bucket.test.ts` moves a namespace's data from celld to CellB and back through
one bucket, and `test/p08f-celld-kv.test.ts` checks celld's large-value path.
`test/p08h-workerd-kv-queue-storage.test.ts` runs the same requests on `workerd serve --data-dir`
and on CellB in workerd's format and compares what each stored: the same files at the same paths,
the blobs byte for byte, the databases' pragmas, schemas (in order, as SQLite keeps their text) and
rows. `test/p08g-workerd-kv-queue-bindings.test.ts` checks the binding's refusals and shapes, and
`test/p08i-celld-kv-queue-migration.test.ts` the move of celld-layout data in workerd's format
(and that nothing moves in celld's).

## What breaks

The binding is workerd's (`src/workerd/api/kv.c++`, `src/bindings/kv-workerd.ts`) in front of
workerd's service, so it answers as `workerd serve`'s does, in both storage formats:

- refusals read as workerd's: `TypeError: Key name cannot be empty.`, `"." is not allowed as a key
  name.`, `KV PUT failed: 414 UTF-8 encoded length of 513 exceeds key length limit of 512.`,
  `KV PUT failed: 413 Metadata length of … exceeds limit of 1024.`, `KV PUT failed: 400 Invalid
  expiration_ttl of 30. Expiration TTL must be at least 60.` (an absolute `expiration` must be at
  least 60 seconds ahead), `KV GET failed: 400 Invalid cache_ttl of 10. Cache TTL must be at least
  30.`, `KV GET failed: 400 Invalid key_count_limit of 1001. …`, `KV GET_BULK failed: 400 You can
  request a maximum of 100 keys`, and a bulk get takes only `"text"` and `"json"`;
- `getWithMetadata()` reports `cacheStatus: "MISS"` (workerd serve keeps no cache), `list()`
  `cacheStatus: null`; list cursors are workerd's (base64 of the last key);
- a bulk get answers the Map workerd's binding builds from its service's JSON object, which leaves
  out keys that are array indices (`"7"`) and `__proto__`;
- `deleteBulk()` fails as on `workerd serve`, whose KV service does not serve it: `TypeError: The
  RPC receiver does not implement the method "delete".`;
- in workerd's storage format, a namespace does not move with a celld bucket: celld's KV cells are
  read once, into workerd's layout, and nothing is written back in celld's.
