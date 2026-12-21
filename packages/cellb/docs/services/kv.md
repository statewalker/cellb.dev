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
values above 64 KiB are blobs on its `BLOBS` disk. So a Node data directory holds what `workerd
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

Data an older CellB kept in celld's layout (a cell `__KvNamespace:<id>/0`, large values in
`files/kv-blobs/`) moves into the service the first time the project opens, in either format; the
binding's calls wait for it (`src/bindings/celld-migration.ts`). An expiration less than 60
seconds away is written with 60 seconds, workerd's minimum.

## How it is checked

celld's `kv` example and CellB's `kv-values` and `kv-details` projects, on Node and in Chromium;
`kv-details` is judged by `workerd serve`'s recording (`conformance/golden-workerd-serve/`), in
both storage formats (`test/p09-celld-conformance.test.ts` and `e2e-browser/celld-projects.spec.ts`
run it once more in celld's, and `test/p73-workerd-serve-conformance.test.ts` runs `kv` and
`kv-details` in celld's against `workerd serve`'s recordings).
`test/p08h-workerd-kv-queue-storage.test.ts` runs the same requests on `workerd serve --data-dir`
and on CellB and compares what each stored: the same files at the same paths, the blobs byte for
byte, the databases' pragmas, schemas (in order, as SQLite keeps their text) and rows, metadata
beyond Latin-1 among them; and CellB reads what `workerd serve` stored as `workerd serve` does.
`test/p08g-workerd-kv-queue-bindings.test.ts` checks the binding's refusals and shapes, and
`test/p08i-celld-kv-queue-migration.test.ts` the move of celld-layout data in each format.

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
- `getWithMetadata()` reports `cacheStatus: "MISS"` (workerd serve keeps no cache), `list()`
  `cacheStatus: null`; list cursors are workerd's (base64 of the last key);
- a bulk get answers the Map workerd's binding builds from its service's JSON object, which leaves
  out keys that are array indices (`"7"`) and `__proto__`;
- `deleteBulk()` fails as on `workerd serve`, whose KV service does not serve it: `TypeError: The
  RPC receiver does not implement the method "delete".`;
- a namespace no longer round-trips with celld through a bucket, since celld is deprecated: a
  celld node does not read workerd's layout, and CellB reads celld's only to move an older
  CellB's data once (above).
