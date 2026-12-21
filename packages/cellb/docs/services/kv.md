# KV

Each `kv_namespaces` entry gives the Worker an `env.<BINDING>` with the Workers KV API. CellB runs
celld's own KV code, so values, limits and error messages match celld's, and a namespace's data
moves with its cell. (The code is celld's `services/kv.js`, vendored as `vendor/celld/kv.js` with
only an export added.)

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

## A namespace is a cell

A namespace lives in a cell `__KvNamespace:<id>`. Its key does not depend on the script, so every
project in a fleet that names the same namespace id reads the same data, as on celld. Values above
1 MiB are kept outside the cell in a FilesApi (on celld, the fleet bucket), using celld's own
prepare / put / get / sweep protocol. The limits are the constants of celld's `celld_logic::kv`:
keys up to 512 bytes, values up to 25 MiB, metadata up to 1 KiB.

## How it is checked

celld's `kv` example and CellB's `kv-values` and `kv-details` projects, on Node and in Chromium;
`kv-details` is judged by `workerd serve`'s recording (`conformance/golden-workerd-serve/`), and
`test/p08g-workerd-kv-queue-bindings.test.ts` checks the binding alone.
`e2e/p11f-celld-one-bucket.test.ts` moves a namespace's data from celld to CellB and back through
one bucket.

## What breaks

The binding answers as `workerd serve`'s does (workerd's binding in front of its own KV service,
`src/workerd/server/kv/kv.js`), over celld's storage (`src/bindings/kv-workerd.ts`):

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
- `deleteBulk()`, which workerd serve's KV does not serve, is celld's.
