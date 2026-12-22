---
"@statewalker/cellb": minor
---

The Cache API keeps what `put()` stores, as `workerd serve` keeps it (statewalker/cellb.dev#534),
where it always missed. `caches.default` and `caches.open(name)` are workerd's `caches` over a
port of the cache service `workerd serve` gives a `wrangler.jsonc`: `put()` refuses with
workerd's errors (a request that is not a `GET`, a `206`, `Vary: *`, an error response, a used
or locked body) and stores, for as long as that service does, what it stores (`Cache-Control`'s
`s-maxage`, `max-age`, `no-store`, `private`, `no-cache`, `Expires`, `Set-Cookie`, a request's
`Authorization`; at most 512 MiB a body); `match()` answers a fresh entry with
`cf-cache-status: HIT`, `Range` (206, 416), `If-None-Match` and `If-Modified-Since` (304), with
immutable headers, a `Content-Encoding: gzip` or `br` body stored compressed and decompressed
again; `delete()` tells whether it removed a fresh entry; keys are the URL or `cf.cacheKey`;
named caches are separate. The API's shape is workerd's (`Cache`, `CacheStorage`, the methods it
does not implement, global scope refusing its I/O); Workers a Worker Loader loads have no cache,
as on workerd serve. `Response` takes workerd's `encodeBody` (`"automatic"`, `"manual"`).

Entries are files: on Node in the data directory, `<data>/cache/<default or SHA-256 of the
name>/<SHA-256 of the key>`, workerd serve's own layout and record format, so either runtime
reads what the other stored on the same directory (a celld-format directory keeps them in
`files/cache/`, a browser in OPFS, in `cache/` of its `filesDir`); without a data directory they
are kept in memory. Migration: none; nothing was stored before. Rollback: an older CellB ignores
`cache/` and its Cache API misses again; the directory can be deleted at any time.
