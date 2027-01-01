# @statewalker/cellb

## 0.36.1

### Patch Changes

- 14a2611: An object with `ctx.waitUntil()` work in flight stays in memory, as on workerd. Before, it was hibernated 10 seconds after its last event: a Workflow's step longer than that was started again beside itself each time its status was asked, and after its last retry the instance failed with "Attempt 6 of step … did not finish".

## 0.36.0

### Minor Changes

- 132cb64: A large project starts sooner on Node. `loadProject(dir, { prepared: "<folder>" })` keeps the project's bundle in a folder and takes it from there while the configuration, the modules and CellB are the same; `prepareProject(dir, { prepared })` makes it ahead, in a container image's build. The bytes of WebAssembly and data files a project imports stay beside its bundle instead of being written into its bundle as base64 (#720).

## 0.35.0

### Minor Changes

- daf3d08: `ctx.access`, as Cloudflare Access fills it on Cloudflare: a host option `access` says that a real Access team stands in front (`{ team, aud }`, or `cellb serve --access-team --access-aud`), and then each request needs Access's JWT, checked by CellB, or gets a 403; or that the visitor is the one `access.dev` invents (`"dev"`), as `wrangler dev` does. Without the option nothing changes, except a warning about an `access.dev` block.
  
  `startProjectShards` on Node drops CellB's own control headers (`x-cellb*`) from the requests given to its `fetch`: a client could address objects and entrypoints directly with them.

## 0.34.0

### Minor Changes

- c11f899: `runtime.moves` works in a browser too: chosen Durable Objects and Workflow instances move between a running tab and a running Node host, both ways (statewalker/statewalker-root#1219).
- 06c9d00: `runtime.moves` moves chosen Durable Objects and Workflow instances from one running Node host to another, with their facets and alarms, while both hosts go on serving their other objects (`stop`, `receive`, `handOver`, `open`, and `cancel`, `takeBack`, `deleteCopy`). An object is active in one place at a time, and every step can be repeated after a restart (statewalker/statewalker-root#1218).
- cbf1251: A Workflow's instances are kept where `workerd serve` keeps them, `workflows/miniflare-workflows-<name>/`, with the ids it gives them: each goes on with the other's instances, and an instance can move between them. Instances stored under the earlier key, which held the Worker's name, move in at the next start with their alarms (on a bucket and over shards they keep it, so a browser fragment host refuses to import instances of a single runtime) (statewalker/statewalker-root#1220).

## 0.33.0

### Minor Changes

- 424c807: `browserProjectRuntime({ isolateScript, isolates: (id) => boolean })` chooses which loaded Workers get a Dedicated Worker; the others stay in the host's realm, the data of their facets with them. A browser host that ran without `isolateScript` can isolate the code it does not trust to yield, and keep what its own loaded code stored (#700).

## 0.32.0

### Minor Changes

- 40cc273: On Node, a Worker Loader can limit the memory of each Worker it loads, as workerd's `workerLoader.limits.memoryMb`: `"worker_loaders": [{ "binding": "LOADER", "limits": { "memory_mb": 128 } }]`, or `WORKERD_ISOLATE_MEMORY_MB` for the loaders that set none. A Worker over its limit ends alone: its calls reject with `Worker has exceeded memory limit.`, the next `get()` of its id loads it again, and handles taken before keep failing. Without a limit nothing changes: a Worker that fills its memory can end the process, as in workerd. `dispose()` now also stops loops that Node.js 24 could not stop.

## 0.31.3

### Patch Changes

- 9602180: On Node, a loaded Worker (Worker Loader) whose thread runs out of memory, or ends in any other way, no longer ends the whole process: its calls in flight reject, where they were never answered, and the next `get()` of its id loads it again. A facet of one of its classes starts again at the next `ctx.facets.get()`, over the same database; before, it failed until it was aborted. V8 can still abort the process when a thread runs out of memory, before Node ends the thread (docs/gaps.md). The same recovery holds after `abortIsolate()` and `dispose()`, and in a browser when the Dedicated Worker cannot start.

## 0.31.2

### Patch Changes

- 1cdf693: In a browser, a Durable Object that another object's event creates can read its own SQL storage in its constructor. CellB took the creating object for the current one, so the new object's cursors were refused ("Cannot perform I/O on behalf of a different Durable Object"). Node and Chromium with `AsyncContext` were not affected.
- 1cdf693: `globalThis.fetch`, `self.Request` and the other Workers globals read through the global object are the globals in a module that declares the same name, as on workerd. Bundling replaced them by the bare name, so a module that exports its own `fetch()` and calls `globalThis.fetch()` called itself without end. In a browser it ran out of memory.

## 0.31.1

### Patch Changes

- 01b38eb: A runtime that closes while an object is still writing (past the grace period) no longer ends the process: the commit scheduled after the object's turn found the database closed and threw an uncaught `ObjectClosedError`. The call whose writes were not committed now always fails; it could end as if they were saved.

## 0.31.0

### Minor Changes

- 2da9563: Static assets answer as `workerd serve` does: the asset server is now a port of workerd's own router (`src/rust/assets-router`). A `Range` request gets the whole file with status 200 and no `Cache-Control`; a method other than GET and HEAD on an asset is a 405; a miss is a 404 with an empty body (also through `env.ASSETS`, which now ignores `run_worker_first`); `_headers` rules apply to redirects, 404s and 405s too and can unset a header (`! name`); with `run_worker_first` rules, `not_found_handling` answers before the Worker; `.assetsignore` is supported (it used to stop the project from loading), as are `base_path`, `run_worker_first` exceptions (`!/…`, with workerd's startup errors), weak `If-None-Match`, workerd's Content-Types (`.md` is `text/markdown; charset=utf-8`), a 307 to a path's canonical encoding where its segments are not in it (`/@scope/x.js` → `/%40scope/x.js`, which browsers follow; a client that does not follow redirects sees the 307) and the compatibility flags `assets_navigation_prefers_asset_serving` / `assets_navigation_has_no_effect`. Nothing stored changes.
  
  R2 answers as `workerd serve` does too: errors carry workerd's messages and codes (`put: The specified object name is not valid. (10020)`, `list: MaxKeys params must be positive integer <= 1000. (10022)`, `put: The MD5 checksum you specified did not match what we received. …`) instead of celld's `R2 <op> (binding <NAME>): …`; an empty key is a key (except in a files-backed fleet bucket, which refuses it), a key with a `.` or `..` segment is not; `delete()` takes more than 1000 keys and `list()` refuses a limit outside 1–1000 instead of clamping it; `put()` checks `sha1`/`sha256`/`sha384`/`sha512` and refuses more than 8 KiB of `customMetadata`; `head()` and a failed `onlyIf` report the object's whole `range`, a `get()` range is clamped to the object and one past its end is refused; `onlyIf` follows RFC 7232 precedence with weak ETags; an R2Object serializes in workerd's property order. Nothing stored changes.
- 2da9563: Static assets answer as `workerd serve` does in three more places. The warnings about bad `_redirects` and `_headers` lines go to the host's log, as `service <name>-assets: <warning>` (workerd serve's `service_warning`), not to `console.warn`, where a Worker's logs (and a test's log capture) took them: a new `log` host option (`ProjectHost.log`, `loadProject`'s, `browserProjectRuntime`'s) receives them, by default stderr on Node and `console.warn` in a browser. A page's request through the ServiceWorker now carries its `mode` and `destination` to the Worker as the `Sec-Fetch-Mode`/`Sec-Fetch-Dest` a browser sends on the wire (control headers `x-cellb-sec-fetch-mode`/`-dest` between the ServiceWorker and the tab), so `not_found_handling` answers a browser navigation as on workerd serve. `/cdn-cgi/` stays an ordinary path and no Miniflare debug header is sent, as workerd serve (the `assets-routing` scenario records both). Nothing stored changes.
- 3f67b8f: In a browser, a facet of loaded code keeps its data when its code changes (statewalker/cellb.dev#646), as on workerd and on Node. Its OPFS pool was named after the loaded Worker's id, so a class from another `LOADER.get(id)` started on empty storage. Each such facet now has a pool of its own, named by the facet (`<pool>-ISO-facet.<digest>`), with the facets beneath it; the isolate it leaves gives the pool back before the next one opens it. `sahpoolOpener`'s `release()` now returns a promise that settles once the pool's files are given back, and `exportFiles()` takes a filter.
  
  Migration: automatic. A facet with no pool of its own yet copies what the pool of the id now loaded holds of it, with the facets beneath, and leaves that pool as it was. Data that only the pool of an earlier id holds stays there, unread, as before. Rollback: an older CellB reads the former pools, as they were at the upgrade.
- 3f67b8f: `node:zlib` works in browser bundles under `nodejs_compat` (statewalker/cellb.dev#647), where every call threw: zlib, gzip and raw deflate, one-shot (`deflateSync`, `gunzip`…) and as streams (`createInflate`…), with Node.js's options, errors, `info`, `bytesWritten`, trailing data and gzip members, `crc32` and `constants`. Brotli and Zstandard functions load and throw when called. New dependencies: `pako` and `readable-stream`. Nothing stored changes.
- 2da9563: A `cellb build` folder's static assets now give the ETags `workerd serve` gives on the project's sources, wherever the folder is served from (statewalker/cellb.dev#274). `cellb build` records each asset's modification time in the sources, in ns, in `cellb.json` (`modified`: `{ "/index.html": "<ns>" }`), and `loadProject` of a built folder (over HTTP, from a FilesApi or from Node's disk) gives each asset that time rather than the copy's own; over HTTP, where a file has no time, the ETag was the SHA-256 of the bytes. The format stays `cellb-build/1`: the field is optional, and an earlier CellB ignores it. Folders built before keep their ETags (the SHA-256 of the bytes over HTTP, the copies' times on disk) until they are rebuilt. Nothing stored changes.
- 2da9563: The Cache API keeps what `put()` stores, as `workerd serve` keeps it (statewalker/cellb.dev#534),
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
- 2da9563: WebSocket `close()` answers as `workerd serve` by the project's compatibility flags: without
  `pedantic_wpt` an end takes the codes 1000–4999 but 1004–1006 and 1015 (with it, only 1000 and
  3000–4999), the 123-byte reason limit follows `websocket_close_reason_byte_limit` (on from
  compatibility date 2026-03-03; `no_websocket_close_reason_byte_limit` turns it off, and
  `non_pedantic_wpt` turns `pedantic_wpt` off), and a reason without a code is refused with
  workerd's message. Nothing stored changes.
  
  The constructors of `WorkerEntrypoint`, `DurableObject` and `WorkflowEntrypoint` check their
  arguments as workerd's JSG does: called without `new` they throw JSG's TypeError, `ctx` must be
  an object (`WorkerEntrypoint`), a DurableObjectState (`DurableObject`, named
  `DurableObjectBase`) or an ExecutionContext (`WorkflowEntrypoint`), and `env` an object or a
  function. Every DurableObjectState the runtime makes is branded as one.
- 2da9563: Durable Objects: with `handle_cross_request_promise_resolution` (on from 2024-10-14), a `Promise.withResolvers()` promise an object made and another request (a Worker's event, another object's) settles now waits for the object's open `blockConcurrencyWhile()` sections in Chromium too, where stateless Worker events are now marked as object events are (statewalker/cellb.dev#339); `wd-actor-cross-context-promise` and the new `do-cross-request-promises` scenario answer as workerd serve in Node and in Chromium. Without the flag, browser bundles no longer hold them. `new Promise(executor)`'s own resolvers still settle at once: Worker code's `Promise` stays the realm's, whose identity code relies on. In-browser sites now get the gated timers bundles get (statewalker/cellb.dev#518). Nothing stored changes.
- 2da9563: A Cache API match of a body stored compressed (`Content-Encoding: gzip` or `br`) goes out of `cellb serve` as it was stored, with its `Content-Length`, as `workerd serve` sends it, where it was decoded and compressed again, chunked (statewalker/cellb.dev#607). Worker code still reads it decoded. Nothing stored changes.
  
  `fetch()`, a Fetcher, a service binding, `ctx.exports` and a Durable Object's stub take `encodeResponseBody` as workerd's Request does (statewalker/cellb.dev#608): `"manual"` gives the answer's body as the far side sends it, still in its `Content-Encoding`, and a server sends such an answer on as it is; a Request made with it, used as an init or cloned, keeps it, one made from it as its input does not; any value other than `"automatic"` or `"manual"` throws `TypeError: encodeResponseBody: unexpected value: <value>`, checked after `cf`. A `fetch()` to the network still reads its answer decoded, since the host's `fetch()` gives no way to the bytes it received.
  
  A request a Durable Object, an entrypoint of `ctx.exports` or a service binding to the project's own entrypoint receives gets a signal of its own, made by its Worker's flags as workerd makes it (statewalker/cellb.dev#605): under `enable_request_signal` it aborts with `AbortError: The client has disconnected` once the caller gives up on the call before its answer came (or while the far side still streams its body), and a subrequest takes it only under `request_signal_passthrough`; without the flag it never aborts so. It followed the caller's own signal, with the caller's reason, whatever the flags, even after the call was over.
  
  In a browser, code a Worker Loader loads gets workerd's `Headers`, `Request`, `Response` and `fetch()` of its own compatibility date and flags, as in a Node isolate (statewalker/cellb.dev#590): code loaded from Blob URLs read the realm's own `Headers`, `Request` and `Response` (one byte per character, no `encodeBody`) unless it predated `cache_option_enabled`, and code loaded through a site read workerd's for the newest flags. An answer such code makes with `encodeBody: "manual"` now reaches its caller decoded, as on workerd (statewalker/cellb.dev#574). A loaded module that declares one of these names itself keeps its own, where it used to fail to load with a SyntaxError (`fetch` and `console` too).
  
  An answer a Worker Loader's code gives from its isolate keeps what it has on workerd (statewalker/cellb.dev#574): its body's length, so `cellb serve` sends it with its `Content-Length` where it used `transfer-encoding: chunked`, and, made with `encodeBody: "manual"`, its encoded bytes, which the caller reads decoded and `cellb serve` sends on as they are, where it compressed them a second time. A Response such code returns from an RPC method keeps `encodeBody: "manual"` too, as workerd's serialization does: its caller reads its bytes as they are.
  
  On an in-browser site, code a Worker Loader loads reads the globals of its own compatibility date and flags (statewalker/cellb.dev#554): its `process`, `Buffer` and `global` under its own `nodejs_compat_v2`, and none without it, where it read the project's (a `process` object even for code without the flag); its `Headers`, `Request`, `Response` and `fetch()` workerd's by its own flags (`cache` refused without `cache_option_enabled`), also when it runs in the site's own realm, where it read the project's. Code a browser isolate loads from Blob URLs gets `global` under its own `nodejs_compat_v2` too, where it had none.
  
  A Fetcher that code a Worker Loader loads calls (a service binding or a Durable Object stub its loader gives it, one a call returns, its own `ctx.exports`) builds the request and follows its redirects under the loaded code's own compatibility date and flags, as workerd's Fetcher does in the calling isolate (statewalker/cellb.dev#609): `fetch_redirect_error`, `strip_authorization_on_cross_origin_redirect`, the methods and `cache` it takes. It followed its loader project's. An error the loader's Fetchers and entrypoints throw reaches loaded code in an isolate of its class (`TypeError`, `RangeError`, `DOMException`), where it reached it as an `Error`, and without the host's frames in its stack.
- 2da9563: D1 runs as `workerd serve` runs it: workerd's D1 client now talks to workerd's own D1 Worker (`src/workerd/server/d1/d1.js` from workerd 1.20261217.1, vendored unchanged in `vendor/workerd-d1` by `scripts/vendor-workerd-d1.mjs`) in place of Miniflare's simulator and celld's rules: a database is an object of its class `D1Database`, reached through its entrypoint with props `{ database: <id> }`. `exec()` runs one statement per line, as Cloudflare documents (celld split by SQL syntax: a multi-line statement in `exec()` now fails with `D1_EXEC_ERROR: Error in line 1: …: incomplete input: SQLITE_ERROR`; run it with `prepare().run()`). Results carry workerd's `meta` (`served_by: "workerd"`, timings of 0, `last_row_id` also for reads, no `served_by_region`), a session's bookmark is the time and a count answered only to a session that sent one (no longer `celld:primary`), and refusals read as workerd's (`BEGIN`: workerd's transaction message; `ATTACH`, `TEMP`: `not authorized: SQLITE_AUTH`; `VACUUM`: `cannot VACUUM from within a transaction: SQLITE_ERROR`; other SQLite failures `<message>: SQLITE_<code>`). `ctx.storage.sql.ingest()` is only there under the `experimental` compatibility flag, as in workerd (`createCellRuntime({ sqlExperimental: false })` hides it; a runtime built by hand keeps it).
  
  Storage. In celld's storage format (deprecated; CellB 0.30's default) nothing changes: databases stay in celld's namespace `cells:v1:d1:__D1Database`, tables in the object's own SQLite, which celld, Miniflare's simulator and workerd share, in a data directory and in a celld fleet's bucket. In workerd's storage format a database now lives where `workerd serve` keeps it: namespace `uniqueKey` `D1Database`, so its object id is workerd's and a workerd bucket holds it under `v1/do/<namespace_hash("D1Database")>/<id>/`, with the same tables and rows for the same requests (a data directory's file is `d1/D1Database/<id>.sqlite`).
  
  Migration (workerd's storage format only): a database CellB stored before (cell `__D1Database/<id>`, celld's namespace key; bucket namespace `<script>-__D1Database`, where CellB 0.30 kept it in a workerd cluster's bucket) is copied into the new object on its first open while the new one holds no table of its own: tables, rows, `sqlite_sequence`, then indexes, views and triggers, in one transaction, before any query reaches the new object. The old object is then marked moved (KV key `cellb:d1-moved-to-workerd-D1Database`) and never copied again; its data is kept. On a bucket (or an LTX store) both are the store's objects, a bucket's owned by one node at a time: the new object looks for the old one in the store's own listing first (opening it only to look would create it), then reads it through the runtime, from its owner. Upgrade a cluster's CellB nodes together: a CellB 0.30 node goes on writing the old object, which no upgraded node reads again.
  
  Rollback: an earlier CellB reads the old objects, which still hold each database as it was when it moved, in a data directory and in a bucket; writes made after the move are only in the new objects (`d1/D1Database/<id>.sqlite`, or `v1/do/<namespace_hash("D1Database")>/` in a bucket). To keep them, copy their tables back into the old objects before rolling back, and delete the `cellb:d1-moved-to-workerd-D1Database` key there to let a later upgrade move them again.
- 2da9563: The local data directory in workerd's storage format is `workerd serve --data-dir`'s (statewalker/cellb.dev#274): each Durable Object namespace in `<data>/<uniqueKey>/` (keyed by the wrangler migrations as workerd keys them), each object as `<id>.sqlite`, facets as `<id>.<n>.sqlite` numbered in `<id>.facets`, the namespace's alarms in its `metadata.sqlite` (`_cf_ALARM`, with the object's name), D1 in `d1/D1Database/`, R2 in `r2/`, KV's `kv/blobs/` and `cache/` made at start. The same requests on `workerd serve` and on CellB leave the same files, byte for byte for objects, facets, D1, KV and alarm indexes, and each reads the directory the other wrote. CellB no longer records an object's name in its `_cf_METADATA` (key `0x63656c6c`). `put({ k: undefined })` stores nothing for `k`, as workerd. A D1 database without `database_id` is named by its binding in workerd's format, as `workerd serve` names it (statewalker/cellb.dev#516). The browser OPFS pool uses the same layout (see `opfs-layout-workerd.md`).
  
  Migration: on its first open in workerd's format, a data directory an earlier CellB wrote is moved in place: `<Class>_<id>.sqlite` and its facets' files to `<uniqueKey>/`, `__D1Database_workerd_<id>.sqlite` to `d1/D1Database/`, `files/r2/` to `r2/`, the alarms of `__cellb_alarms.sqlite` and the names kept in `_cf_METADATA` into each namespace's `metadata.sqlite`; `__cellb_migrations.sqlite` is removed and class keys are workerd's from then on (a deleted class's data is kept, as workerd keeps it). A D1 database kept under its `database_name` moves into the binding's object on first open (the old object keeps its data, marked moved).
  
  Rollback: back up the data directory before upgrading. To go back, move each `<uniqueKey>/<id>.sqlite` back to `<Class>_<id>.sqlite` (and `d1/D1Database/<id>.sqlite` to `__D1Database_workerd_<id>.sqlite`, `r2/` to `files/r2/`); facets' files and pending alarms (`_cf_ALARM`) are not restored by an older CellB, which re-arms an alarm only when its object next runs.
- 2da9563: New data is kept in workerd's storage format: a runtime, a project or a fleet node that names no format and finds no data keeps its objects as `workerd serve` does (workerd's ids and tables; a data directory or an OPFS pool laid out as `workerd serve --data-dir`; a bucket as a workerd cluster's). celld's format is deprecated. Until now the default was celld's, and workerd's was opt-in (`format: "workerd"`, `CELLB_STORAGE_FORMAT=workerd`).
  
  Existing data keeps the format it is in, with nothing to do and nothing converted. The format now comes from, in order: the `format` option (or the storage's own: `celldBucket`, `workerdBucket`), the data already there, `CELLB_STORAGE_FORMAT` (`celld` or `workerd`), then workerd's. CellB reads which format a data directory (`loadProject(dir, { data })`, `cellb serve --data`, `startProjectShards`' `data/s<i>`, together), an OPFS pool (a project's browser shards' pools, together), or a bucket (S3, OPFS, IndexedDB, `store`; a celld fleet's `cells/`, `nodes/`, `wake/` against a workerd cluster's `v1/`) holds, from what is there: it writes no marker, so a workerd-format data directory stays byte for byte `workerd serve`'s. Data CellB 0.30 wrote in its default format (celld's) stays in celld's, and each such storage logs one deprecation warning (the host's `log`, else the console) naming the data; name the format (`format: "celld"`, `cellb serve --format celld`) to keep it without the warning. Its conversion to workerd's format is to come: an object made by `newUniqueId()` in celld's format has an id workerd's format does not accept (statewalker/cellb.dev#326). Data in both formats is refused until the format is named. The browser's `startProjectShards` and `joinProjectShards` take a `format` too, for every shard. Flat files that tell no format (CellB's own and the services' records, no object yet) are taken as celld's, 0.30's default, unless `CELLB_STORAGE_FORMAT` names one.
  
  `cellb serve` on an empty bucket now starts a workerd cluster, whose nodes need the cluster key (`--cluster-key` or `WORKERD_CLUSTER_KEY`): a new fleet in celld's format names it (`--format celld`). A bucket that holds a celld fleet keeps it. `CELLB_STORAGE_FORMAT=celld` restores the old default where nothing else names a format. The `CellRouter`'s default format follows `CELLB_STORAGE_FORMAT` too (workerd's without it): name the shards' format when they keep celld's. Data already stored is not changed, in either format.
- 2da9563: A listener's exception is the Worker's, as on workerd, by `spec_compliant_dispatch_exceptions` (on from 2026-09-15; statewalker/cellb.dev#274). On Node an exception thrown by a listener of an `EventTarget` Worker code can reach (its own `new EventTarget()`, an `AbortController`'s signal, a Request's `signal`, a `MessageChannel` port, a WebSocket, the global scope) was rethrown as an uncaught exception of the host process, which ended CellB. Worker code now gets workerd's `EventTarget`, `AbortController`, `AbortSignal`, `MessageChannel`, `ErrorEvent`, `addEventListener`, `removeEventListener`, `dispatchEvent` and `reportError`, on Node and in browsers: with the flag the exception is reported as workerd's global scope reports it (a non-cancelable `error` ErrorEvent at the global, message `Uncaught …`, then one line on stderr) and the other listeners run; without it the first one ends the dispatch and propagates out of `dispatchEvent()` or `abort()`. A WebSocket whose `message` listener threw fails as workerd's does (an `error` event, its peer closed with 1006 `WebSocket disconnected without sending Close frame.`, later sends dropped), and a MessagePort dispatches the exception as `messageerror` (without the flag, as a second `message`). The `dispatch-exceptions` projects check both ways against `workerd serve`. `CellRuntimeOptions.dispatch` and `bundleWorker`'s `dispatch` take the Worker's policy. A timer's callback that throws (`setTimeout`, `setInterval`, in a Durable Object too) is logged as the Worker's uncaught exception and an interval goes on, as workerd's IoContext logs it; a `queueMicrotask()` callback's is reported at the Worker's global (its `error` event, then the log) and the next task runs, and its argument is checked with workerd's message. On Node both were uncaught exceptions of the host process (statewalker/cellb.dev#594).
  
  A function `AsyncLocalStorage.snapshot()` or `AsyncLocalStorage.bind()` returns in a request runs in that request alone, as workerd's `bind_asynclocalstorage_snapshot_to_request` makes it (on from 2025-06-16): in another one it throws `Error: Cannot call this AsyncLocalStorage bound function outside of the request in which it was created.`, and so does an `AsyncResource` made in a request inside a store or in a Durable Object's event. A stateless event is a request of its own; all the events of one Durable Object instance, its constructor's too, share one, as a workerd actor's. What a module's top level binds runs anywhere, as everything does without the flag. On Node a project's `node:async_hooks` is Node's with workerd's checks; the browser polyfill checks the same and now has `AsyncResource` (`bind()`, `runInAsyncScope()`, static `bind()`, `asyncId()` 0). A WebSocket end's listeners run in the request that accepted it. The `als-snapshot` projects check this against `workerd serve`. `CellRuntimeOptions.bindAsyncLocalStorageSnapshot` and `bundleWorker`'s option of that name take the flag. Nothing stored changes.
- 2da9563: The Workers and Durable Object APIs answer as `workerd serve` does (no change to what is stored; celld 0.6.3 buckets and both storage formats stay readable). An uncaught error in a Worker answers `500` with the body `Internal Server Error` and logs `Uncaught <stack>` on stderr (empty after `passThroughOnException()`); a handler, or an object's `fetch()`, returning something other than a `Response` fails with workerd's `TypeError`; `request.cf` carries `clientIp`. Errors crossing a Durable Object stub cross as workerd's serialization carries them (standard error classes kept, others become `Error`, own properties dropped, no `rejected:` prefix), a missing RPC method is workerd's `The RPC receiver does not implement the method "<name>".`, and a stub's `fetch()` refuses an invalid or non-HTTP URL and gives a response with immutable headers. `get()`/`getByName()` validate a `retry` policy, `jurisdiction()` exists, and `idFromString()` of another namespace's id ends its message with a period. Storage: `put(key, undefined)` and `list()` with both `start` and `startAfter` reject, an uncloneable value throws `DataCloneError`, and `setAlarm()` checks its argument and requires an `alarm()` handler. SQL refusals use workerd's wording. The Worker's global `addEventListener("unhandledrejection" | "rejectionhandled")` works in Node and in browsers.
- 2da9563: Durable Object SQL storage answers as `workerd serve` does. `ctx.storage.getCurrentBookmark()` gives workerd's local bookmarks (a commit counter: `_cf_METADATA` key 2 in workerd's storage format, in memory in celld's), `waitForBookmark()` resolves, and `getBookmarkForTime()` and `onNextSessionRestoreBookmark()` refuse: there is no point-in-time recovery. Async KV and alarm operations run when they are called, so inside `transactionSync()` they roll back with it. A cursor steps one row ahead (`rowsRead`), reports `reusedCachedQueryForTest`, gives the rows before a failing row, and throws when used from another Durable Object. SQLite errors carry workerd's code suffix (`database table is locked: SQLITE_LOCKED`, so `DROP` while a cursor is open matches workerd's message), `sqlite_*()` functions and unknown virtual-table modules are refused, and `PRAGMA data_version` reads as workerd's. Sibling `blockConcurrencyWhile()` sections run one after another, a nested one at once, and a `scheduler.wait()` set outside the open sections resolves once they end (Node; Chromium has no async context for it). Stored data is read as before. In workerd's storage format a new object's `_cf_KV` and `_cf_METADATA` are created with workerd's own statement text, so its file is byte for byte what `workerd serve --data-dir` writes (files written earlier keep their schema text and stay readable both ways), and asking for a bookmark writes `_cf_METADATA` key 2, an integer, as workerd does. celld's format is unchanged.
- 2da9563: Errors cross every boundary as workerd 1.20261217.1 serializes them, in the mode the Worker's
  compatibility settings choose: `enhanced_error_serialization` (on from compatibility date
  2026-04-21, off with `legacy_error_serialization`), by date and by flag, on Node and in Chromium
  (statewalker/cellb.dev#350):
  
  - `structuredClone()`, Durable Object storage values, V8 queue messages, WebSocket attachments,
    JS RPC (arguments and results across service bindings, Durable Object stubs, `ctx.exports`, a
    Worker Loader's entrypoints and RpcTargets), Workflows (a step's results and errors, what
    `run()` throws) and the cancel reason of a stream sent over RPC.
  - With the flag, an error is written in workerd's own encoding: its type (EvalError, URIError,
    AggregateError and SuppressedError too), a custom `name` and its own properties are kept;
    across JS RPC and as a stream's cancel reason it arrives without the sender's stack, and a
    DOMException keeps its own properties. Without it, V8's encoding: the type by name (others
    become `Error`), the message, the stack and the cause, nothing else.
  - What a JS RPC callee throws, or its `fetch()` fails with, reaches the caller as workerd tunnels
    it: `remote: true`; without the flag rebuilt from its description (a custom name becomes part
    of the message: `Error: MyError: m`, with the caller's stack), with it a copy without the
    sender's stack. A Durable Object's RPC errors carry `durableObjectId` with the flag, and those
    of an RpcTarget it returned in both modes. A stream canceled over RPC without the flag gets
    workerd's own reason ("ReadableStream sent over RPC was canceled or released by the remote
    execution context.").
  
  A Worker Loader's code follows its own `compatibilityDate` and `compatibilityFlags`
  (`WorkerCode`), compiled as workerd compiles them: `nodejs_compat` and `nodejs_compat_v2` (its
  `process`, `Buffer`, `global`, `setImmediate`, `clearImmediate`), `cache_option_enabled` and
  `enhanced_error_serialization`. `getDurableObjectClass(name, { props })` gives `props` to
  `ctx.props` of each facet made of the class.
  
  `cache_option_enabled` (on from 2024-11-11, off with `cache_option_disabled`), for a project and
  for loaded code: without it, `new Request()` and the global `fetch()` refuse a RequestInit's
  `cache` as workerd does (`The 'cache' field on 'RequestInitializerDict' is not implemented.`); a
  Request given as the init passes.
  
  Stored values keep workerd's encodings (V8's error tag, workerd's host tags 10 and 24), which
  CellB 0.30 already reads: nothing is migrated, and an older CellB still reads what this one
  stores (it drops a legacy error's `cause`).
- 2da9563: The callbacks of `nodejs_compat`'s timers are the Worker's on a Node host too
  (statewalker/cellb.dev#594). A callback of `setImmediate`, or of `node:timers`' `setTimeout`,
  `setInterval` and `setImmediate` (imported or `require()`d), that throws is logged as the
  Worker's uncaught exception, as workerd logs its timers', where it was an uncaught exception of
  the host process, which ended CellB; an interval goes on. `process.nextTick` (the global's and
  `node:process`') queues its callback as workerd's does, with `queueMicrotask()`: an exception is
  reported at the Worker's global, the next tick runs, and a callback that is no function throws
  `TypeError: cb is not a function` when its tick runs, in browsers too. The global `setImmediate`
  refuses a callback that is no function with workerd's message. Read through the global object,
  `setTimeout`, `setInterval`, `clearTimeout` and `clearInterval` (and with nodejs_compat
  `process`, and on Node `setImmediate`) are the Worker's own, as on workerd
  (`globalThis.setTimeout === setTimeout`), in bundles on every host; such a property assigned is
  read back as assigned, and a module that binds the name it reads (`export const setTimeout =
  globalThis.setTimeout?.bind(globalThis)`, as unenv's `node:timers`) gets the global. On Node
  `setImmediate` is still Node's, run in Node's check phase (docs/gaps.md).
  
  Code a Worker Loader loads gets the Node.js modules of its own date and flags, as on workerd
  (statewalker/cellb.dev#595): `node:async_hooks` alone under `nodejs_als`, and every `node:*`
  module (by its bare name too) under `nodejs_compat`. On Node a loaded Worker's thread had none of
  them, whatever its flags (`No such module "node:buffer"`), and in the project's realm
  `nodejs_als` alone gave none; they are the thread's own Node.js modules. In a browser, where
  loaded code had none either, they are CellB's polyfills, in a loaded Worker's isolate, in the
  project's realm, and on an in-browser site under the project's nodejs_compat.
  
  `AsyncLocalStorage` is workerd's on every host (statewalker/cellb.dev#596): `enterWith()` and
  `disable()` throw `asyncLocalStorage.enterWith() is not implemented` and
  `asyncLocalStorage.disable() is not implemented`, and `exit()` runs its callback with no store,
  as `run(undefined, …)`. On Node both worked as Node's (and Node's `exit()` disabled the store),
  and in a browser `enterWith()` worked and `disable()` dropped the store; this holds under
  nodejs_compat and under `nodejs_als` alone, for the project's code and for code a Worker Loader
  loads. On Node, nodejs_compat's `process.getBuiltinModule("node:async_hooks")` gives the module
  the Worker imports, with the same classes, as on workerd: it gave Node's own, which bound
  nothing to a request.
  
  Code a Worker Loader loads follows its own compatibility date and flags for its listeners'
  exceptions and its AsyncLocalStorage binding, as on workerd (statewalker/cellb.dev#600): under
  its own `spec_compliant_dispatch_exceptions` a listener's exception is reported at its own global
  scope (its own `error` listeners, not its loader's), and without it the exception propagates out
  of `dispatchEvent()`; each call into it is a request of its own, so under its own
  `bind_asynclocalstorage_snapshot_to_request` a function bound in one call throws in the next. It
  followed its loader's flags in the project's realm, and in an isolate reported every exception
  and bound nothing. A loaded Worker's thread on Node has workerd's `addEventListener`,
  `EventTarget`, `reportError` and the other event globals, which it lacked.
  
  Worker code's event targets call the `on<type>` handler workerd calls (statewalker/cellb.dev#598):
  the `on<type>` property of any event target, not only the standard handler attributes
  (`target.onfoo = fn` before `dispatchEvent(new Event("foo"))`, and the global's
  `globalThis.onfoo`, on Node its `globalThis.onerror` too), read before the listeners run and
  called after the capturing ones and before the others, with the global as `this`. On Node every
  listener of an event now sees its `currentTarget` and `eventPhase`, which Node's own EventTarget
  cleared after the first listener.
  
  A listener of Worker code that returns a value (an `async` listener's promise) gets workerd's
  warning, once per event target, in the inspector of the Node process or thread it runs in
  (statewalker/cellb.dev#601): `An event handler returned a promise that will be ignored…`, which
  a DevTools attached to `node --inspect` shows. Nothing is printed, as workerd prints it only
  under `--verbose`. A WebSocket's `on<type>` handler's return value counts as a listener's.
  
  A Worker's `new WebSocket(url)` client socket whose `message` listener throws is errored out as
  on workerd (statewalker/cellb.dev#599): an `error` event carries the exception, the socket is
  CLOSED without a `close` event, later sends and closes do nothing, and on Node its connection is
  dropped (the server sees 1006). `cellb serve` passes WebSocket closes as `workerd serve` does:
  an end its listener failed drops the client's connection (it was closed with 1000), a close
  without a code stays without one (1005), a client's 1001 or 1011 reaches the Worker's end as it
  came (the bridge threw an uncaught `InvalidAccessError` on it), and a client that goes away is
  a disconnect (1006). Sockets through celld's peer tunnel to an object on another node do the
  same.
  
  A request answered with a WebSocket is traced as workerd traces it (statewalker/cellb.dev#599):
  it lasts as long as the session, records no `http.response.status_code` (neither does the
  `fetch` span of a subrequest that asks for a WebSocket), and ends with outcome `exception` (the
  exception workerd reports, `Error: Network connection lost.`) when a listener of the Worker's
  own end failed it, `responseStreamDisconnected` when the client went away, else `ok`. A Durable
  Object whose standard WebSocket a listener failed can hibernate again (it stayed pinned, waiting
  for a `close` event that never comes).
  
  Each call into a Worker's entrypoints, through `ctx.exports` or a service binding (to the Worker
  itself or to another project of a fragment host), is a request of the callee's own, as on workerd
  (statewalker/cellb.dev#597): with `bind_asynclocalstorage_snapshot_to_request` a function
  `AsyncLocalStorage` bound in the caller throws in the callee, one bound in one call throws in the
  next, and the callee binds by its own compatibility flags; its rejections are its own Worker's.
  
  An RpcTarget a stateless request sends (to a Durable Object, say) is called back in that request,
  as on workerd (statewalker/cellb.dev#597): a function `AsyncLocalStorage` bound in another request
  throws in its methods, where it ran.
  
  An `AsyncResource` made in a request inside an `AsyncLocalStorage` run of `undefined` (or in
  `exit()`, or after an `await` in one) is bound to that request, as workerd's async frame binds it
  (statewalker/cellb.dev#597): it throws in another request, where it ran.
- 2da9563: Compatibility flags: a project's `compatibility_date` and `compatibility_flags` compile as
  workerd 1.20261217.1 compiles them (each flag on from its date unless its disable name is given,
  the flags others imply from a date), and every flag CellB acts on follows that, by date and by
  name (statewalker/cellb.dev#274):
  
  - `nodejs_compat` is on from compatibility date 2026-08-04 (`no_nodejs_compat`, and
    `no_nodejs_compat_v2` for the implied `nodejs_compat_v2`, turn it off), so a new project gets
    `node:*` without naming it; `process.env` holds the text `vars` where nodejs_compat implies
    `nodejs_compat_populate_process_env` (not under `nodejs_compat_v2` alone).
  - `nodejs_als` alone gives `node:async_hooks` (on Node, Node's own, and only that module).
  - Worker code gets workerd's `navigator` and `Navigator` from 2022-03-21 (`global_navigator`):
    `userAgent` `Cloudflare-Workers`, `hardwareConcurrency` 1, `platform` "", `sendBeacon()`
    through the Worker's `fetch`, `language`/`languages` from 2025-05-19
    (`enable_navigator_language`), read-only properties; none before (or with
    `no_global_navigator`). A bundle substitutes `globalThis.navigator` too, and keeps it
    assignable; an in-browser site substitutes the bare names only.
  - A WebSocketPair's ends and `new WebSocket()` clients start with `binaryType` "blob" from
    2026-03-17 (`websocket_standard_binary_type`), else "arraybuffer".
  - `storage.deleteAll()` deletes the alarm from 2026-02-24 (`delete_all_deletes_alarm`),
    `delete_all_preserves_alarm` keeps it.
  - `createProjectRuntime(...).unsupported` reports a flag named both ways, which workerd refuses.
  
  docs/workerd-matrix.md gains a "Compatibility flags" section: every flag of the pinned workerd
  (parsed from a verbatim copy of its `compatibility-date.capnp`) with CellB's status and the
  precise difference where a Worker can tell. Nothing stored changes.
- 2da9563: More compatibility flags behave as workerd 1.20261217.1's, by date and by flag
  (statewalker/cellb.dev#274):
  
  - `web_socket_auto_reply_to_close` (on from compatibility date 2026-04-07): a WebSocketPair end
    replies to a close frame by itself and is CLOSED in its `close` event; without the flag (an
    earlier date, or `web_socket_manual_reply_to_close`) it is half-open as workerd's: CLOSING in
    its `close` event, still able to `send()`, and its own `close()` is the reply.
    `accept({ allowHalfOpen })` takes any value by its truthiness, as JSG does (only `undefined`
    leaves the flag to decide). A hibernatable socket (`ctx.acceptWebSocket()`) no longer replies
    by itself, whatever the date, as workerd's: `webSocketClose()` sees it CLOSING, and its
    `close()` is the reply (partyserver and the Agents SDK make it); a handler that does not
    close leaves the client waiting, as on workerd.
  - `udp_ingress` (on from 2026-12-16): `connect()`'s socket is workerd's `Socket`, its members on
    its prototype, and gives `protocol` ("tcp") from that date or with the flag, none before it or
    with `no_udp_ingress`. `udp_ingress` and `no_udp_ingress` are no longer reported as flags
    CellB does not honour.
  - `no_global_importscripts` (on from 2024-03-04): Worker code has no `importScripts` in a browser
    either (a browser worker's own is no longer Worker code's), and without the flag (an earlier
    date, or `global_importscripts`) it has workerd's, which throws "Failed to execute
    'importScripts' on 'WorkerGlobalScope': the method is not implemented.", on every host.
  
  Nothing stored changes.
- 2da9563: More of what Worker code sees is workerd 1.20261217.1's (statewalker/cellb.dev#274):
  
  - On Node, Worker code has `self`, its global scope, as on workerd: `self === globalThis`
    (`self.self` and `globalThis.self` too), in a project loaded from its sources, a `cellb build`
    folder and a Worker a Worker Loader loads. Node's realm itself still has no `self`.
  - `MessageChannel` and `MessagePort` are globals of Worker code only under
    `expose_global_message_channel` (on from 2025-08-15), and the Performance classes
    (`PerformanceMark`, `PerformanceObserver`…) only under `enable_global_performance_classes` or
    `enable_nodejs_perf_hooks_module` (implied by nodejs_compat from 2026-03-17), as on workerd;
    `EventCounts` never is. Projects dated earlier no longer get a `warnings` line for either flag.
  - Under nodejs_compat a project's `process` reports workerd's Node.js version for its flags,
    not the host's: `v24.22.2` (`process.versions.node` `24.22.2`, the other components empty)
    from 2026-11-24 (`nodejs_process_version_24`), `v22.23.4` before, and neither `version` nor
    `versions` without `enable_nodejs_process_v2`, on Node (a view of the host's `process`) as in
    a browser (CellB's own, which said `v22.0.0`). `globalThis.process` and `self.process` are the
    bundle's `process`, and assigning one replaces the other, as on workerd, never the host's.
  - Worker code has `URLPattern` on every host, as on workerd: the host's, else (Node.js 22) a
    polyfill, never installed in the host realm. In a browser a project dated before 2026-12-01
    (or with `no_temporal`) no longer sees the browser's `Temporal`.
  - `setTimeout()` and `setInterval()` return what workerd's return for the project: node:timers'
    `Timeout` under `enable_nodejs_global_timers` (implied by nodejs_compat from 2026-02-10, so
    for new projects), with `ref()`, `unref()`, `hasRef()`, `refresh()`, `close()` and the timer's
    number as its primitive value, in a browser as on Node (which gave Node's own `Timeout`);
    numbers without it, on Node too. `clearTimeout()` and `clearInterval()` take either form. The
    errors for a callback that is no function, the delays past 2³¹−1 ms and
    `util.promisify(setTimeout)` follow the same mode, and `globalThis.setTimeout` is
    `setTimeout`. The timers still wait for the input gate, and log what their callback throws.
  - Worker code's timers and `self` are one writable property each, as on workerd's global
    object: `globalThis.setTimeout = f` (as fake timers do) is what `setTimeout()` calls, and stays
    the bundle's, never the host realm's; a module declaring such a name itself still reads the
    global one through `globalThis.setTimeout`.
  - A body's Blob (`blob()` of a `Request` or a `Response`) has workerd's type: the
    `Content-Type` parsed and serialized as workerd's MimeType does, its parameter values in their
    case (`text/plain;charset=UTF-8` for a string body, which was `text/plain;charset=utf-8`).
  - `connect()` to an address the network refuses, at port 80 or 443 (as `host:80` or
    `{ hostname, port: 443 }`), rejects with workerd's error and its hint: "… It looks like you
    might be trying to connect to a HTTP-based service — consider using fetch instead".
  - `structuredClone(Cloudflare)`, or of anything holding the `Cloudflare` global, throws
    workerd's `DataCloneError`: 'Could not serialize object of type "Cloudflare". This type does
    not support serialization.'
  - A flag a project names that its date turns on anyway gets `workerd serve`'s warning on the
    host's log (`log`, else `console.warn`): "service <name>: The compatibility flag
    nodejs_compat became the default as of 2026-08-04 so does not need to be specified anymore."
  - A `compatibility_date` `workerd serve` refuses (one after today, UTC by the host's clock, one
    after 2026-12-31, the newest workerd 1.20261217.1 supports, or one it cannot parse) is named in
    `unsupported` with workerd's words, as `compatibility_date: <date> (workerd refuses it: …)`.
    The project still runs.
  
  Nothing stored changes.
- 2da9563: Header values and status texts in Worker code hold any text, as on `workerd serve` (statewalker/cellb.dev#530). `new Headers({ "x-t": "€ 東京" }).get("x-t")` gives `"€ 東京"` and `new Response("x", { status: 400, statusText: "€" })` is accepted, where both threw `TypeError: Cannot convert argument to a ByteString`. As on workerd, a value is kept as the UTF-8 of its text, and that is what reaches the client, a server `fetch()` calls, a Durable Object, a service binding or a loaded Worker (a Latin-1 character such as `é` now leaves as its two UTF-8 bytes, not one byte); incoming bytes reach Worker code decoded as UTF-8, an invalid byte as U+FFFD. Worker code's `Headers` checks and trims as workerd's (`TypeError: Invalid header name.`, `TypeError: Invalid header value.`, whitespace at either end trimmed) and has workerd's `getAll("Set-Cookie")`; a status text may hold any text but a control character other than a tab (`TypeError: Invalid statusText`; under `pedantic_wpt`, the Fetch standard's reason phrase). `new Response(body, otherResponse)` copies its status, status text, headers and WebSocket, `Response.json(undefined)` gives `"undefined"` (refused under `pedantic_wpt`), cloning a WebSocket handshake's response is refused, and a `fetch()` result's status text is `""` unless the server's reason phrase is ASCII, all as on workerd. A service binding's fetch to another host carries the status text the target set, and `env.ASSETS.fetch()` takes headers of any text. The classes are workerd's over the host's own, so `instanceof Headers`, `Request` and `Response` hold for any of them, and an ASCII value is never copied. On Node, code a Worker Loader loads has them in its isolate (its stack frames now name its main module, as workerd's do); in a browser, code a Worker Loader loads from Blob URLs keeps the browser's own classes (docs/gaps.md). Nothing stored changes.
- 2da9563: Durable Objects: the input lock now holds what workerd's holds. A `setTimeout()`/`setInterval()` callback set outside an object's open `blockConcurrencyWhile()` sections fires once they have ended, as `scheduler.wait()` already did (statewalker/cellb.dev#518); a held interval is one tick and `clearTimeout()` drops a held callback. With `handle_cross_request_promise_resolution` (on from 2024-10-14), a `Promise.withResolvers()` promise an object made and another request settles settles once the object's open sections end (`wd-actor-cross-context-promise` now answers as workerd serve, statewalker/cellb.dev#339; a native promise's own resolvers still settle at once). In Chromium, which has no async context, sibling sections now run one after another and timers are held too (statewalker/cellb.dev#346), told apart through the `node:async_hooks` polyfill's frames and V8's async stack traces. Nothing stored changes. Across workerd's cluster port, a call to an object on another node now continues the caller's trace: CellB sends and reads `startEvent.userSpanContext` as workerd 1.20261217.1 does (statewalker/cellb.dev#515).
- 2da9563: KV and Queues run `workerd serve`'s own services in both storage formats and store what `workerd serve --data-dir` stores, where it stores it. workerd's `kv.js` and `queues.js` (v1.20261217.1) are vendored unchanged in `vendor/workerd-services/` (`scripts/vendor-workerd-services.mjs`) and wired as `workerd serve` wires a project: the Durable Object classes `KVNamespace` and `QueueShard` (uniqueKeys `KVNamespace` and `QueueShard`, so the same object ids), each object's database at `<data>/kv/KVNamespace/<id>.sqlite` and `<data>/queues/QueueShard/<id>.sqlite`, each namespace's alarm index `metadata.sqlite` (`_cf_ALARM`), and KV values above 64 KiB in `<data>/kv/blobs/<id>/b/<random>`, byte for byte (on a bucket, in the bucket, as a workerd cluster keeps them: below). Durable Objects in workerd's format now create `_cf_KV` and `_cf_METADATA` with workerd's exact statement text, as `sqlite_master` keeps it.
  
  The bindings are workerd's (`kv.c++`, `queue.c++`) in front of those services, so they answer as `workerd serve`'s. KV refusals read as workerd's (`TypeError: Key name cannot be empty.`, `"." is not allowed as a key name.`, `KV PUT failed: 414 …`, `KV GET failed: 400 Invalid cache_ttl of 10. …`, `KV GET_BULK failed: 400 …`), `getWithMetadata()` reports `cacheStatus: "MISS"`, list cursors are workerd's, a bulk get takes only `"text"` and `"json"`, and `deleteBulk()` fails as on `workerd serve`. A Queue takes any `delaySeconds` (a negative one is due at once), refuses as workerd (`Queue send failed: Payload Too Large`, `Content Type "text" requires a value of type string, …`, `Unknown Internal Error (15000)` from compatibility date 2026-03-12), honours the `queues_json_messages` and `queue_expose_error_codes` flags, and leases batches as `workerd serve` does under `max_concurrency`. `queue()` gets workerd's batch: message ids of 32 hex digits, `bytes` bodies as an `ArrayBuffer`, the queue's metrics, and each message settled as `workerd serve`'s queue service settles it (a `queue()` that throws retries what it did not ack; a batch whose body does not decode fails each delivery at once).
  
  KV on a bucket several nodes share (a fleet node's, celld's fleet or workerd's cluster, and a browser's `s3`, `opfs`, `idb` or `store` bucket) is wired as workerd v1.20261217.1 wires it when it joins a cluster (`cli/project.rs` `kv_services`): `BLOBS` is a `bucket` service of path `kv` in the bucket, `BLOB_CACHE` the node's own files, and `CLUSTERED` is true. A value over 64 KiB is then one object of the bucket, its bytes as they are: `v1/services/kv/<namespace object id>/b/<64 hex>` in a workerd cluster's bucket, where workerd's cluster keeps it (a real workerd node and a CellB node read each other's), and `services/kv/<namespace object id>/b/<64 hex>` in a celld fleet's. Every node reads it, after the node that wrote it is gone too: before, such a value stayed in the files of the node that wrote it (a Node fleet node's memory), unread by the others and lost with that node. Each node caches the values it read or wrote in `kv/blob-cache/` of its own files (a Node fleet node's `data` directory, else its memory, at most 1 GiB as kv.js caps it; a browser's project files). As in a workerd cluster, each node keeps the rows it read, and the keys it found missing, for the read's `cacheTtl` (60 s unless the call names one), which its own writes update and nothing else does: a node may answer a key as it was up to that long before another node changed it, and `getWithMetadata()` then reports `cacheStatus: "HIT"`. The threads of `startProjectShards({ files })` keep the blobs in the files they share (`services/kv/`), with no cache. Values over 64 KiB that unreleased builds of CellB kept in a node's own files on a bucket were never in a release (0.30, the last one, kept KV in celld's layout), so nothing moves them.
  
  celld is deprecated, and CellB now targets full compatibility with workerd: celld's KV and queue code is gone, and KV and queue data no longer round-trips with celld through a bucket. A celld node does not see what CellB writes to a KV namespace or a queue, nor CellB what a celld node writes there. Durable Objects, D1 and R2 keep their layout in a celld bucket. Don't upgrade a CellB node of a celld fleet whose KV namespaces or queues celld nodes still use: the migration below empties the celld-layout cells it moves (in a bucket, as soon as the node can take them: until then its own KV and queue calls fail), and celld nodes would then find them empty.
  
  Migration (both storage formats; a data directory, a bucket, or an LTX store): KV entries and pending queue messages an older CellB (such as 0.30.0) kept in celld's layout (cells `__KvNamespace:<id>/0` with values over 1 MiB in `files/kv-blobs/`, and `__Queue:<queue>`) move into workerd's services the first time the project opens; the bindings' calls wait for it. Each entry or message is written through workerd's service and leaves the old cell once written, in sets of up to 64 rows, each set's deletion durable before the next set is written: a move that stops (the process ends, the service fails) goes on from the rows still there, at the next open or, while the project runs, at the next call 5 seconds later; until it is done, the bindings' calls fail with the reason, and none reads a namespace or a queue half moved. A process that dies within a set may write that set again (a KV entry with the same value, before any call is answered; a queue message may then be delivered twice: queues deliver at least once). What workerd's services cannot take stays in the old cell, named in one warning per kind, and everything else moves: keys workerd's KV refuses (`""`, `.`, `..`, over 512 bytes), entries its service refuses (metadata over 1024 bytes, a value over 25 MiB), entries or messages that cannot be read as CellB kept them (metadata or a body that does not parse, a value's file gone or cut short), and messages that were not pending (on their way to a dead-letter queue, or purged). Once a move got through every row, the old cell is marked moved (table `__cellb_moved` in it): later opens move nothing more from it, so a row that stayed never comes back over what the Worker wrote since, and the warning names it again at each start. An expiration less than 61 seconds away is written as 61 seconds (workerd's minimum is 60), one after 2038 is kept, and an entry already expired is dropped; a message keeps its remaining delay, but its attempt count starts afresh. In a data directory the old cell files stay, holding only what did not move.
  
  On a bucket (a fleet node's, celld's fleet or workerd's cluster, and a browser's `s3`, `opfs`, `idb` or `store` bucket) the old cells are the bucket's objects, which one node owns at a time: `cells/__KvNamespace:<hex>/` and `cells/__Queue:<hex>/` in a celld fleet, and in a workerd cluster the objects of `<script>-__KvNamespace` and `<script>-__Queue` (`v1/do/<namespace_hash>/<hex>/`, where CellB 0.30 kept them). Each node looks for them in the bucket's listing, which opens and creates nothing, and asks each one found, through the runtime, to move its data: its owner moves it inside the cell, once (a node asking while it moves gets that move's outcome), and answers only once the move is done and durable. Each node's KV and queue calls wait for that answer. While the move cannot be done (the old cell's owner is unreachable, say), they fail with the reason, and a call 5 seconds later tries again: no node reads a namespace or a queue half moved, or empty. Values over 64 KiB move with the rest, into the bucket's blobs (below). A value over 1 MiB that CellB 0.30 kept in a Node fleet node's files, which were the node's memory, is gone already: its entry stays in the old cell, named in the warning. A D1 database moves as `d1-workerd.md` says. Each node opens the old cells it finds once at each start, to ask. Upgrade a fleet's CellB nodes together: a CellB 0.30 node still running reads a moved namespace or queue empty, and its calls fail while an upgraded node holds the old cell. In a workerd cluster whose workerd nodes wrote to a namespace too, a key both wrote takes the moved value.
  
  An LTX store moves its old cells the same way, through the runtime, once its own listing finds them: the LTX log the threads of `startProjectShards({ files })` share (its values over 64 KiB too, into the blobs the threads share), and a browser's `ltx` directory (one runtime, so every value moves, those over 1 MiB from its files directory).
  
  Rollback, data directory: back up the data directory before upgrading. An older CellB reads only the celld-layout cells, which the migration empties of what moved: to go back, restore the backup (data written since is in `kv/` and `queues/`, which an older CellB does not read). An old cell left as the migration left it keeps its `__cellb_moved` mark, so a later upgrade would not move what an older CellB wrote into it meanwhile: restore the backup rather than running an older CellB on the migrated directory.
  
  Rollback, bucket (or LTX store): copy the bucket (its prefix; an LTX store's directory) before upgrading. An older CellB reads only the old cells, which the move empties of what moved and marks moved, and not what was written since, which is in workerd's objects (`cells/workerd-state:kv:KVNamespace:<hex>/` and `cells/workerd-state:queues:QueueShard:<hex>/` in a celld fleet or an LTX store, `v1/do/<namespace_hash("KVNamespace")>/` and `v1/do/<namespace_hash("QueueShard")>/` in a workerd cluster) and KV's blobs (`services/kv/`, in a workerd cluster `v1/services/kv/`). To go back, stop every node, then put back the old cells' keys from the copy (remove the keys under each old cell's prefix, then copy the copy's): the rest of the bucket stays as it is, and the copy holds no mark, so a later upgrade moves the old cells again. This was not tested on a bucket.
- 2da9563: More of workerd's data-directory layout in workerd's storage format (statewalker/cellb.dev#274), each compared with a real `workerd serve` run:
  
  - Cron Triggers run on workerd's own cron service (its `cron.js`, vendored unchanged): each Worker's schedule is a `Schedule` object in `cron/Schedule/`, its alarm in that namespace's `metadata.sqlite`, byte for byte as `workerd serve` keeps it, and each runtime continues the other's schedule. Its retries are workerd's (2 s, doubling, at most six). Node and OPFS.
  - Facets of a Worker Loader's class run in the root's format and are numbered in the root's `<id>.facets` with their own facets; `ctx.facets.delete` removes their files, their facets' with them, as for facets of the project's own classes.
  - A class deleted by a migration keeps its directory as it was (as `workerd serve` keeps it); none is made for a class that never stored anything.
  - `joinFragmentShards({ format: "workerd" })` lays each shard's OPFS pool out as workerd's data directory. A fragment's `exportData()` carries the layout's paths and one `metadata.sqlite` per namespace with every shard's alarm rows; `importData()` gives each shard only its own objects' rows.
  - A node of workerd's cluster (`workerdBucket`) keeps its objects in `<data>/do/<uniqueKey>/`, marked `.cluster`, as `workerd serve --cluster-addr` does.
  
  Migration, on the first start in workerd's format:
  
  - `__cellb_cron.sqlite` moves into the schedule's object: its last fired occurrence becomes the schedule's `fired`, an occurrence missed since then runs once, and the file is removed.
  - A loaded code's facet database that CellB 0.30 kept in celld's tables is converted to workerd's tables on its first open (KV rows and the alarm kept; celld's internal tables dropped), in one transaction.
  - A cluster node's earlier local copies in `<data>/<uniqueKey>/` are no longer read: each object is restored from the bucket into `do/<uniqueKey>/` on its first open. The old directories can be deleted.
  
  Rollback: back up the data directory (or export the pool) before upgrading. An older CellB ignores `cron/` and starts its cron state afresh (an occurrence may run twice, or be missed, around the switch). It reads a converted facet database as empty: copy it back from the backup. Before taking a cluster node back to an older CellB, delete `<data>/__cellb-copies.sqlite`, so that the older one restores every object from the bucket rather than keep a stale copy from `<data>/<uniqueKey>/`.
- 333ba4b: Workers of one runtime pass live objects to each other through their service bindings, as on
  workerd: functions, `RpcTarget`s, stubs, class handles, Requests, Responses and several streams.
  Before, such a call failed with `DataCloneError`. Over a link to another host they still do.
  
  A Durable Object can store another Worker's `ctx.exports.X({ props })` stub, class handle or
  persistent stub: read back, it reaches the Worker it came from. A facet of another Worker's class
  has that Worker's `ctx.exports`, compatibility flags and stored stubs, not its parent's. Values
  stored before read as they did. `loadProject` takes `serviceName`, the name other projects reach
  the project by; a fragment host gives each fragment's id.
- 2da9563: A Worker sees its own compatibility flags and modules as on workerd (statewalker/cellb.dev#274). `Cloudflare.compatibilityFlags` is workerd's object for each project: every enable flag of workerd's schema, experimental ones too, in its field order, `true` or `false` as the project's date and flags compile (a new project reads `nodejs_compat: true` without naming it), frozen, with no prototype, on an instance of workerd's `Cloudflare` class (`Illegal constructor`; `[object Cloudflare]` from 2024-09-26, `set_tostring_tag`). It was a Proxy, `true` for each flag any project in the realm named. Bundles and sites give each project its own; where projects share a realm, the realm's `globalThis.Cloudflare` is the last-loaded project's. `bundleWorker` takes `compatibilityFlags` and `cloudflare`.
  
  Every module of a project sees workerd serve's `import.meta` (one bundled module, `index.js`), on Node, in browser bundles and on sites: from compatibility date 2026-11-17 (`new_module_registry`) `main` true, `url` `file:///bundle/index.js`, `filename`, `dirname` and workerd's `resolve()` (a bare Node.js built-in as `node:<name>` under nodejs_compat_v2; workerd's errors); before it, an empty object with no prototype, so `import.meta.url` is undefined there, as on workerd. It was the bundle file's (`main` false). `node:module`'s `createRequire()` takes what workerd's takes, a `file:` URL or an absolute path, and throws workerd's `ERR_INVALID_ARG_VALUE` TypeError otherwise (`createRequire(import.meta.url)` before 2026-11-17), on Node and in browsers.
  
  `createProjectRuntime(...).warnings`, a new list beside `unsupported` (also on `loadProject`'s project, a fleet node, a hosted fragment and a browser fragment pool's `add()`, and logged by `cellb serve` and browser shards), names each flag CellB always behaves as on that the project's date leaves off but a later date turns on (`compatibility_date: <flag> is off until <date>[ (implied by <flag>)], but CellB behaves as with it on`; the Node.js module flags under nodejs_compat only), so a project with an older date is told where it gets newer behaviour than workerd's. Nothing stored changes.
- 2da9563: `require()` in a Worker Loader's CommonJS module now gives what workerd's gives, by the loaded code's own compatibility date and flags (statewalker/cellb.dev#562). An ES module gives its default export when its `__cjsUnwrapDefault` export is `true` (truthy with the new module registry), else its `"module.exports"` export when it has one; then, with the legacy registry, its default export under `export_commonjs_default`, its namespace without `require_returns_default_export`, else its default export or a copy of its namespace with no prototype; with the new registry (`new_module_registry`), a module of the code gives its namespace and a built-in its default export. CommonJS, text, JSON, data and wasm modules give their value (their namespace, `{ default }`, before 2022-10-31). A specifier that names nothing throws workerd's error: `Module not found: <specifier>` with the new registry, `No such module "<path>".` with the legacy one (`TypeError: Invalid module specifier "<specifier>".` for a path out of the bundle's root), where it threw esbuild's `Dynamic require of "<specifier>" is not supported` on Node. A namespace that esbuild made of a bundled module has a namespace's shape (no prototype, `[object Module]`, not extensible). The ES module of a `{ cjs }` module exports only its default (its `__cellbCommonJs` export is gone).
  
  Code a Worker Loader loads now gets a `Cloudflare` global of its own, for its own compatibility date and flags (`[object Cloudflare]` and its own `compatibilityFlags`), where it got its loader's, and each of its modules gets its own `import.meta`, as on workerd: with the new module registry `url` `file:///bundle/<module name>`, its `filename` and `dirname`, `main` true for the main module alone and `resolve()` against the module's URL; before it an empty object with no prototype (statewalker/cellb.dev#559). On Node in a worker thread and in a browser isolate the realm's `globalThis.Cloudflare` is that one too; where loaded code shares its loader's realm, the name gives its own.
  
  A dynamic `import()` the bundler leaves to run time (a computed specifier) now resolves as workerd's, by the project's own compatibility date and flags, on Node, in browser bundles (`bundleWorkerForBrowser`, `cellb build`) and on in-browser sites (statewalker/cellb.dev#557): as workerd serve bundles a project into one module, `index.js`, it answers for itself (`./index.js`, `file:///bundle/index.js` with the new module registry), a built-in module workerd registers for the flags is the one a static import of it gets (`(await import(name)).join === join`), and anything else rejects with workerd's error: `Module not found: <URL>` (`TypeError: Invalid module specifier: <specifier>` for no URL) with the new module registry, `No such module "<path>".` with the legacy one (`No such module "<specifier>"` for a path out of the root), where it got the host's (Node's `Cannot find module`, a browser's `Failed to fetch dynamically imported module`), or loaded a `data:` or `https:` URL. Code a Worker Loader loads resolves its computed imports against its own modules the same way, by its own flags, on every host. A bundle with such an `import()` is built a second time, with a table of its built-in modules.
  
  The `require()` that `node:module`'s `createRequire()` makes is now workerd's, by the project's own compatibility date and flags, on Node, in browser bundles (`bundleWorkerForBrowser`, `cellb build`) and on in-browser sites (statewalker/cellb.dev#558), where it was the host's (Node's `require()`, or the browser polyfills' registry). As in workerd serve's one module, `index.js`, it finds the bundle itself and the built-in modules workerd registers, the instance a static import of each gets. With the new module registry it resolves a URL against the path given (`./index.js?x`, `/bundle/index.js`), gives the bundle's namespace and a built-in's default export, and throws `Module not found: <specifier>`, or `Circular dependency when resolving module: file:///bundle/index.js` while the bundle is evaluated; with the legacy one it resolves a path from the path's directory, gives a module's default export (a copy of its namespace with no prototype when it has none, its namespace without `require_returns_default_export`), throws `No such module "<path>".`, `Invalid specifier path: <specifier>`, `Invalid referrer path: <path>`, and refuses a path with a query or a fragment. A Node.js built-in's bare name is its `node:` one under `nodejs_compat_v2` only. The `require` function has no name and no `resolve` or `cache`. In a browser, `node:module`'s default export is now workerd's `Module` function, which carries `createRequire`, `isBuiltin` and `builtinModules`; `node:process` exports its members by name too; the `cloudflare:workers` module of a bundle has no default export, as workerd's has none. Code a Worker Loader loads keeps the host's `require()`.
  
  In a browser bundle whose `await` is lowered (`bundleWorkerForBrowser`, `cellb build` and `bundleCompiler` with nodejs_compat), an async generator now makes an AsyncGenerator object, as workerd's does (statewalker/cellb.dev#587), where it made a plain object: `Object.prototype.toString.call(gen)` and `String(gen)` are `[object AsyncGenerator]` (so is the text of a body read under `no_fetch_iterable_type_support`), and its `next`, `return` and `throw` are `AsyncGenerator.prototype`'s. Its body runs as before, and sees the AsyncLocalStorage stores it saw. The generator function itself is still a plain function.
  
  Each thread of `startProjectShards` on Node now runs CellB's own module files, the ones the project's Worker imports, where it ran a bundle of them (statewalker/cellb.dev#566): a thread held two copies of CellB's modules, and what one registered about an object the other did not see, so a thread answered otherwise than one runtime does (a Response made with an empty `statusText` reached the client with the status's own text). Nothing stored changes.
  
  While a Worker's module is evaluated, and in the microtasks it queued then, `fetch()` now rejects and `connect()` throws workerd's `Disallowed operation called within global scope. …` error, as on workerd, where they ran (statewalker/cellb.dev#569): on Node, in browser bundles and on in-browser sites, and for code a Worker Loader loads, at its own global scope (in its loader's realm on Node, and in worker threads and browser isolates). Once the module ran, they behave as before. The Cache API already refused its I/O there. Timers, random values and bindings are not refused there yet.
  
  A project with `no_bundle: true` is no longer bundled on Node: as on workerd serve, its modules are the files of its `main`'s folder by wrangler's module rules (`node_modules` and dot-folders left out), each named by its path from that folder and with its own `import.meta` (`file:///bundle/lib/other.js`, `main` for `main` alone), found by `import()` and node:module's `require()` (statewalker/cellb.dev#560). A `require()` of a CommonJS, text or data module gives its value, as on workerd. Browser bundles, sites and `cellb build` still bundle such a project.
- 2da9563: Worker code reaches public addresses only, as on `workerd serve` with a wrangler configuration. The Worker's global `fetch()`, `cloudflare:sockets`' `connect()` and `new WebSocket(url)` to a loopback, private, link-local, CGNAT or reserved address (workerd's `PeerFilter` ranges: 127.0.0.1, `localhost`, 10.0.0.5, 192.168.x, 169.254.x, 100.64.x, ::1, fc00::/7, fe80::/10) now fail with workerd's errors: `fetch()` rejects with `Network connection failed: connecting to 127.0.0.1:8080 is not allowed` (a WebSocket upgrade with `internal error; reference = …`), `connect()` gives a socket whose `opened` rejects with `proxy request failed, cannot connect to the specified address`, and `new WebSocket(url)` fires `error` and closes with 1006 "Failed to establish websocket connection". On Node the address is checked after DNS, redirects included, and the connection dials the address checked; a tab checks IP literals and `localhost`. Bindings, service bindings, Durable Object stubs, peers, the fleet bucket and the `ai` and `browser` endpoints the host names are not filtered. `global_fetch_strictly_public` stays accepted (it is now the default).
  
  **To keep reaching servers on 127.0.0.1 or the LAN** (a local LLM, a test server), the host opens private addresses, as workerd's `network = (allow = ["public", "private"])`: `loadProject(dir, { network: PRIVATE_NETWORK })` (or `{ network: { allow: ["public", "private"] } }`; `PRIVATE_NETWORK` is exported from every entry point), the same `network` option on `loadNodeProject`, `startProjectShards` (Node and browser), `startFleetNode`, `browserProjectRuntime` and `joinProjectShards`, and `cellb serve --allow-private-network`. A project's wrangler configuration cannot open it. Nothing stored changes.
- 2da9563: A Worker's `env` holds its own bindings and vars only, in the order `workerd serve` gives them (by name, every kind together): CellB's internal `MINIFLARE_BLOBS` and `__CELLS_D1_OBJECTS` are no longer in it.
  
  Bindings read as workerd's: `Object.prototype.toString` and `constructor.name` of a KV namespace, a queue producer, an R2 bucket, a Durable Object namespace, its stubs and its ids give workerd's type names (`KvNamespace`, `WorkerQueue`, `R2Bucket`, `DurableObjectNamespace`, `DurableObject`, `DurableObjectId`), also in a site's minified build. An R2 bucket's methods are on its prototype (it has no own properties); a stub's own keys are `name` then `id`, an id's `jurisdiction` then `name`, all read-only; a Durable Object's stub is a `ServiceStub` (workerd's `Fetcher`, which is now its name) and no longer has `RpcStub.prototype`, as on workerd, and capnweb still passes it on.
  
  A Durable Object that resets fails as on workerd: when its `blockConcurrencyWhile()` callback or its constructor throws, or its code calls `ctx.abort(reason)`, every call in flight or queued fails at once with that error (in the project's error serialization mode, marked `durableObjectReset: true`, `remote` only for a `fetch()` that reached the object, without `durableObjectId`), even one whose method caught the failure; `ctx.abort()` gives an `Error` of the reason as a string, or `Application called abort() to reset Durable Object.`. A stub whose call reached the reset instance keeps failing with that error, and a new stub reaches a fresh instance. A storage failure's `BrokenObjectError` is marked `durableObjectReset` too, and its stub stays broken the same way.
  
  A facet's stub behaves as workerd's Durable Object stub over JS RPC: what the facet's method throws reaches the caller in the facet's error serialization mode (an enhanced copy without the stack, or an error rebuilt from its description), marked `remote` and with `durableObjectId` (in either mode once the facet has started); a method it lacks fails with `The RPC receiver does not implement the method "x".`, a fetch() without a handler with `Handler does not export a fetch() function.`; results and arguments are copied in the Worker's mode, and what a result passes by reference runs in the facet. A facet that resets fails its stubs as a Durable Object does: a stub whose call reached the reset instance keeps failing with its error, and a new stub starts the facet again from its `ctx.facets.get()` callback.
  
  A D1 database an earlier CellB kept moves into workerd's D1 object whole: a virtual table moves by its shadow tables, copied as they are, so a contentless FTS5 index (`content=''`, also with `contentless_delete=1`) still finds its rows and an R*Tree keeps its nodes, and a table whose name merely starts with a virtual table's is moved as the application's (it was left out before). The move commits only once the copy checks out (row counts, FTS5's `integrity-check`, `rtreecheck`), else the database stays where it was, unchanged, and its open fails saying why; the old object is marked moved only once the copy is durable, and an open that finds the copy without the mark marks it then, so a database dropped empty later is not filled again from the old one.
  
  A facet that loaded code moves between a class of the host's (handed to it, say as `ctx.exports.X` in its env) and a class of its own, aborting it in between, is held by one realm at a time: the host closes the facet's database before the isolate opens it. Before, the host kept it open, so after a `ctx.facets.delete()` the host's class still read the deleted database.
- 2da9563: In workerd's storage format the browser's OPFS pool is laid out as `workerd serve --data-dir` lays out its state directory, the same tree as a Node data directory (statewalker/cellb.dev#274): `<uniqueKey>/<id>.sqlite`, facets as `<id>.<n>.sqlite` numbered in `<id>.facets`, each namespace's alarms in its `metadata.sqlite` (`_cf_ALARM`), the bundled services' `d1/`, `kv/`, `queues/` directories. `exportCells()` and `importCells` carry those paths (`.facets` included), so `exportCellFiles` → `importCells` and `exportCells()` → `importCellFiles` give the same tree either way; `importCellFiles` takes workerd's `~` in a namespace's directory (`layout-Gone~1`). `ctx.facets.delete(name)` removes the facet's database and its facets' as workerd serve does, started or not, and keeps their numbers in `<id>.facets` (a data directory or an OPFS pool in workerd's format, no bucket).
  
  Migration: on the first open of a pool in workerd's format, the databases it kept under flat names (`<Class>_<id>.sqlite`, facets `<Class>_<id>_facets_<segment>.sqlite`) move to their workerd paths, and the alarms of `__cellb_alarms.sqlite` (with the names kept in `_cf_METADATA`) into each namespace's `metadata.sqlite`; `__cellb_migrations.sqlite` goes. Celld's format keeps its flat names.
  
  Rollback: export the pool's files (`exportCells()`) before upgrading; to go back, import them into a fresh pool with an older CellB. Pending alarms and facets moved into the layout are not read back by an older CellB.
- 2da9563: R2 on a workerd cluster's bucket (`startFleetNode({ format: "workerd" })`, `workerdBucket`, and a browser's `s3`, `opfs`, `idb` or `store` bucket in workerd's format) runs workerd's own R2 engine over the cluster's bucket, as workerd v1.20261217.1 runs a project's `r2_buckets` when it joins a cluster (`cli/project.rs` `r2_services`: a `bucket` service of path `r2`). An object of R2 bucket `b` is the bucket's object `v1/services/r2/<encodeURIComponent(b)>/<key>`, with its content headers and workerd's record in the user-metadata entry `workerd-r2` (custom metadata, HTTP metadata, checksums, storage class, upload time), where a workerd cluster keeps it: a real workerd node and a CellB node on one bucket read each other's objects (`e2e/p11s-workerd-cluster-blobs.test.ts`). A multipart upload begun on one node can be completed on another: it is S3's own multipart upload of the key (on another store, CellB's parts below `v1/services/r2.uploads/`), and the object's ETag is S3's (`<MD5 of the parts' MD5s>-<parts>` for a multipart one; on another store the same, computed by CellB). SHA checksums a put names are kept. Before, R2 there kept celld's layout (`r2/<bucket>/<key>`), which workerd's nodes do not read. A celld fleet's bucket keeps celld's layout.
  
  **Migration.** CellB 0.30 kept R2 in celld's layout in every bucket (`r2/<bucket>/<key>`, the record `celld-r2`). In a workerd cluster's bucket, those objects move into workerd's layout the first time a node runs a project binding the bucket. Each node looks for `r2/<bucket>/` in the bucket's listing, which creates nothing, and when it finds anything holds the binding's calls until the move is done. One object of CellB's own moves them (`__R2Move`, uniqueKey `CellbR2Move`, one per R2 bucket, in `v1/do/<namespace_hash("CellbR2Move")>/`), owned by one node at a time under the bucket's leases, and asked through the runtime by every node that found the objects (a node asking while it moves gets that move's outcome). While the move cannot be done (its owner cannot be reached, say), the calls fail with the reason, and a call 5 seconds later tries again: no node reads the bucket half moved, or empty. Each object is written into workerd's layout only where its key is free (`If-None-Match: *`), with its bytes, content headers, custom metadata, cache expiry, storage class and upload time, then deleted from `r2/<bucket>/`, the mover committing a write of its own before each (which a node whose lease lapsed cannot make): a move that stops goes on from what is left. Once a move got through every object, the mover is marked moved, so an object that stayed is never moved over what the Worker wrote or deleted since. What stays in `r2/<bucket>/`, unread and named in a warning at each start: an object whose key workerd's layout already holds with other bytes (that one is read), and one the bucket refuses (S3 keeps at most 2 KiB of user metadata, and workerd's record takes a little more than celld's). CellB 0.30's open multipart uploads (`r2-uploads/<bucket>/`) are not carried over: complete them before upgrading. Upgrade a cluster's CellB nodes together: a CellB 0.30 node still running reads the moved bucket empty, and what it writes stays in celld's layout, unread.
  
  **Rollback.** Copy the bucket (its prefix) before upgrading. CellB 0.30 reads only `r2/<bucket>/`, which the move empties, and not what was written since, in `v1/services/r2/<bucket>/`. To go back, stop every node, put back `r2/<bucket>/` from the copy (an object written since can be copied back to `r2/<bucket>/<key>` with a `celld-r2` record, or is lost), and remove the mover's objects (`v1/do/<namespace_hash("CellbR2Move")>/`), so that a later upgrade moves `r2/<bucket>/` again. This was not tested on S3.
- 2da9563: R2 without a fleet bucket now runs on `workerd serve`'s own R2 engine (workerd's `r2.js`, vendored unchanged at v1.20261217.1) over a port of workerd's local bucket store, and stores exactly the files `workerd serve --data-dir` stores in `r2/` (`lock`, `objects/<MD5 of bucket/key>`, `blobs/`, `uploads/`, `tmp/`): one store for every bucket. ETags are R2's (`md5`, `md5(md5s)-N` for multipart objects and puts over 8 MiB), `version` is the MD5 of the store's version, and the SHA checksums a put names are kept in `checksums` (Fixes statewalker/cellb.dev#508). The binding in front of the engine checks what workerd's C++ binding checks (`SHA-256 is 64 hex characters, not 2`, `You cannot specify multiple hashing algorithms.`, range and part-number errors). R2 on a fleet bucket keeps celld's layout.
  
  **Migration.** Buckets in CellB's earlier layout (`r2/<bucket>/objects`, `meta`, `multipart`) are moved to `r2-pre-workerd/<bucket>/` on first open and their objects written into the new store, with their content, metadata, upload time and ETag (an earlier multipart object, which had none, gets `<MD5 of its MD5>-1`); versions change, open multipart uploads are dropped. **Rollback:** stop CellB, move `r2-pre-workerd/<bucket>/` back to `r2/<bucket>/` and remove `r2/{lock,objects,blobs,uploads,tmp}`; objects written since are lost.
- 2da9563: A Worker's `Request` reads its method and `cache` as workerd's, by the project's compatibility date and flags (statewalker/cellb.dev#274), in `new Request()`, `fetch()` and every Fetcher. A method kj does not know is refused, `CONNECT` in any case (`TypeError: Invalid HTTP method string: <method>`), where CellB took any token; from 2024-10-14 (`upper_case_all_http_methods`) every method kj knows is upper-cased (`patch` is sent as `PATCH`), before it only the Fetch standard's six are and a lower-case `patch` is refused. `cache` is refused before 2024-11-11 (`cache_option_enabled`: `The 'cache' field on 'RequestInitializerDict' is not implemented.`, and the `Request` declares no `cache`); after, it takes `no-store`, `no-cache` (from 2025-08-07, `cache_no_cache_enabled`) and `reload` (the experimental `cache_reload_enabled`) and refuses any other (`TypeError: Unsupported cache mode: <mode>`), where CellB took the host's modes. A request with a mode is sent with `Cache-Control` and `Pragma` `no-cache`, each unless it has its own (to the internet as the host's `no-store`, which adds them, a browser without a CORS preflight; the host's `no-cache` sent `Cache-Control: max-age=0`), and a Fetcher's far side reads the `cf` workerd makes of it (`cacheTtl: -1` and `cacheLevel: "bypass"` for `no-store`, refusing another `cacheTtl`; `cacheLevel: "bypass"` for `reload`; `cacheForceRevalidate` for `no-cache`; and `cacheControl` before 2026-11-17, `cache_option_preserves_cache_control`), frozen, with `request.cf` and `request.cache` workerd's: a request keeps a JSON copy of the `cf` it is made with, and one JSON cannot hold (a BigInt, a cycle) makes the constructor throw, as workerd's copy does. A `cf` with `cacheControl` and `cacheTtl`, or `cacheControl` and a `cache` mode, is refused with workerd's errors. The global `fetch()` refuses a redirect under `redirect: "error"` with workerd's `Received a redirect response with redirect mode set to "error".`, where the host gave its own error. From 2026-02-19 (`fetch_iterable_type_support`) a `Request`'s or a `Response`'s body that is an iterable or an async iterable (an Array, a Set, a generator) is a stream of its values, one `next()` per read and no `Content-Type`, where Node read only an async iterable and Chromium neither; with `fetch_iterable_type_support_override_adjustment` (implied by it from 2026-01-15) a sync iterable that is not an Array and has a `toString` of its own is its text; before, any such object is its text, on Node too. A stream body needs no `duplex`: the global `fetch()` on Node refused one without it. These flags and their disable names are no longer reported as unsupported.
  
  The project's flags are read once (`requestPolicyOf`) by its `Request`, `Response`, global `fetch()` and Fetchers, and by a Worker Loader's code for its own date and flags: in process and in a Node isolate in full, in a browser realm its `Request` and `fetch()` without `cache_option_enabled`, an isolate's on a site too, where the loaded code's `process` and `Buffer` also follow its own nodejs_compat_v2 (they followed the project's, so a loaded Worker of an older date without the flag saw `process`, and one with it saw none). A Fetcher's `fetch(url, { cache })` (`ctx.exports`, a service binding, a Durable Object's stub) is refused without `cache_option_enabled` too (statewalker/cellb.dev#553). `TRACE`, which workerd takes, is still refused by the host's `Request`; Chromium streams a request body through the global `fetch()` only over HTTP/2 (docs/gaps.md). Nothing stored changes.
- 2da9563: A Worker's `Request` holds the very `AbortSignal` it is given, as workerd's does (statewalker/cellb.dev#610): `new Request(url, { signal }).signal === signal`, and a copy (`new Request(request)`), a clone and a request given one as its init keep it, so a listener or a property set on `request.signal` is on the signal given. CellB's was the host Request's own signal, which follows the given one: it aborted alike, but was another object. A request made without a signal holds its own, which never aborts and which a copy or a clone does not take (`signal: null` drops one); an incoming request's signal is kept by its copies from 2026-11-17 (`enable_request_signal`), not before, where workerd's incoming request holds none.
  
  A Worker's `Response` has workerd's `cf` (statewalker/cellb.dev#567): `new Response(body, { cf })` keeps a JSON copy of it, read as the same object each time, and a response made from it (`new Response(body, response)`, `Response.json(data, response)`, `clone()`) a copy of that; a Fetcher's answer has none. The `cf` of a `Request` or a `Response` init must be an object, as workerd reads the dictionary: `null`, a number, a string, a boolean or a symbol is refused (`TypeError: Incorrect type for the 'cf' field on 'RequestInitializerDict': the provided value is not of type 'Object'.`, `'InitializerDict'` for a Response), before the request's `cache` and the response's status are checked, and a function's copy fails as workerd's (`SyntaxError: "undefined" is not valid JSON`), where CellB ignored them.
  
  A text body with a lone surrogate holds workerd's bytes (statewalker/cellb.dev#568): `new Response("a\ud800b")` and a `Request` made with such a body (a string, a String object, an object's text) hold the surrogate as its own three bytes (WTF-8, `61 ed a0 80 62`), as jsg converts a string, with a text's content type, where CellB wrote the host's U+FFFD (`61 ef bf bd 62`). Their copies and clones keep the bytes, and a Fetcher and the global `fetch()` send them (`content-length: 5`). A `FormData`'s text is still the host's (docs/gaps.md).
  
  The values of a body's stream are read and sent as workerd's (statewalker/cellb.dev#589). A stream Worker code gives as a body (or an iterable body's) may hold any value: `text()`, `arrayBuffer()` and the other Body methods read an ArrayBuffer or any view of one (a DataView, an Int8Array, a view of a SharedArrayBuffer) as its bytes, and refuse anything else, a string too, with workerd's `TypeError: This ReadableStream did not return bytes.`, cancelling the stream; the host's took a Uint8Array alone (Node: `TypeError: Received non-Uint8Array chunk`). Sent (a Fetcher's request or answer, the Cache API's `put()`, a Worker's answer, the global `fetch()`), a string goes as its UTF-8, and a value neither bytes nor text fails the body as workerd's pump does (`TypeError: Draining read encountered a value that cannot be converted to bytes`; a Fetcher's far side reads the request's body to that point), unless it came while the pump waited for it, which workerd skips.
  
  A Blob's stream knows its length, as workerd's does (statewalker/cellb.dev#604): `blob.stream()` (a Blob's, a File's, a slice's, one a body read) crosses a Fetcher with its `content-length`, and a Worker's answer made of one leaves the wire framed by it, where both were sent `transfer-encoding: chunked`. The realm's own Blob class stays, so `instanceof Blob` holds for a Blob of any origin.
- 2da9563: Three more details answer as `workerd serve` 1.20261217.1:
  
  - A `WebSocketPair` end refuses `close()` before `accept()` with workerd's TypeError (after
    checking the code and reason), and the close-code and reason refusals use workerd's wording
    (`Invalid WebSocket close code: 1005.`).
  - `WorkflowEntrypoint`'s constructor takes only an ExecutionContext (a handler's or an
    entrypoint's `ctx`) and an object, and refuses anything else with workerd's TypeError.
  - `request.cf.clientIp` is the connecting peer's socket address with its port
    (`127.0.0.1:52144`, `[::1]:52144`) under `cellb serve`, as workerd serve gives it; the new
    `withClientAddress(request, { address, port, family })` sets it for a server of your own. A
    request with no peer (in-process, in a browser) gets `127.0.0.1:0` instead of `127.0.0.1`.
  
  Nothing stored changes.
- 2da9563: The S3 object store (`s3ObjectStore`) takes S3's multipart uploads, as `ObjectStore.uploads` (`MultipartUploads`: `begin`, `part`, `complete`, `abort`, `parts`), which workerd's R2 engine uses on a workerd cluster's bucket; a refusal it cannot map otherwise is an `ObjectStoreRefusal` with S3's status and code (`NoSuchUpload`, `InvalidPart`, `EntityTooSmall`, …). Two fixes on every S3 request: a query parameter without a value (`?uploads`, an empty `prefix=`) is signed as S3 expects (S3 refused such requests, `SignatureDoesNotMatch`), and only `GET` and `HEAD` are sent with the cache mode `no-store`, which made `fetch` add `Cache-Control: no-cache` to every `PUT`, so that S3 stored it with each object (an R2 object served it back as its `httpMetadata.cacheControl`). Objects already stored keep it.
  
  R2 reads, lists and deletes a key of any characters: the request to workerd's engine carries the key in a header, now as UTF-8, as workerd's binding sends it (a key beyond Latin-1 failed with a `TypeError`).
- 2da9563: `cellb serve` writes a few more things on the wire as `workerd serve` does. A Worker's `101` answer whose headers hold text beyond ASCII sends the UTF-8 bytes of that text once, as every other answer does, where they went encoded twice (statewalker/cellb.dev#576), and its head starts with `Connection: Upgrade`, `Upgrade: websocket` and the accept key, in that order, as kj-hyper writes them.
  
  A connection to `cellb serve` now waits 15 s for each request's head, as `workerd serve`'s (kj-hyper's header timeout): from its start, and again from the end of its last answer, then it closes without a word (statewalker/cellb.dev#575). An idle kept-alive connection used to close after 5 s (65 s on a celld-format node), so a client sending its next request 10 s later found it closed; a connection that sent nothing, or a head that never ended, was kept 60 s and then answered `408 Request Timeout`.
  
  An encoded `text/event-stream` answer (`Content-Encoding: gzip` or `br`, a `Content-Type` whose type is `text/event-stream` in any case, with any parameters, last in its list) now goes out flushed after each write, as on `workerd serve` (statewalker/cellb.dev#573): each event reaches the client as soon as the Worker writes it, in the bytes and chunks workerd sends, where it waited in the compressor until the body ended. Writes made while the server was still sending go as one, as workerd's draining read takes them, and an empty write is flushed too. Other encoded bodies are flushed only at their end, as before.
  
  A WebSocket that `cellb serve` answers with a Worker's `101` now refuses a message larger than workerd's limit, as `workerd serve` does (statewalker/cellb.dev#580): 32 MiB, or 128 MiB under `increase_websocket_message_size`. At the frame whose header goes past it, the client gets close 1009 `Message is too large: <frame> > <room left>` and the Worker's end an `error` event with workerd's message (`WebSocket protocol error; protocolError.statusCode = 1009; …`), after the messages that came before. The other frames kj-http refuses by their header (RSV2 or RSV3 set, a control frame over 125 bytes, an unexpected continuation, …) are refused the same way, with its close reasons, and text that is not UTF-8 is taken, the Worker getting U+FFFD in it. A frame the socket refused used to take down the whole `cellb serve` process (an unhandled error), whatever its size past 100 MiB, or for invalid UTF-8.
  
  Closing a host (`host.close()`, a runtime's `close()`, a node that stops) now drops every WebSocket its Workers' code accepted, or made and handed over unaccepted, whatever state its close handshake is in, as workerd closes its connections when it shuts down (statewalker/cellb.dev#579): the client sees close 1006 (`WebSocket disconnected without sending Close frame.`, not clean). A half-open socket (the client sent its close, and a hibernatable object's `webSocketClose()` never replied) used to keep its ports open after the host had closed, so that a Node or Bun process never exited.
  
  A request whose client goes away before its answer is complete (a reset connection on `cellb serve`) now ends as workerd's does, whatever `enable_request_signal` says (statewalker/cellb.dev#547). It is no longer waited for: what its handler returns or throws after that goes nowhere and is not logged, where an exception was logged as uncaught. Once the event's `waitUntil()` work is done, its pending subrequests are cancelled (a Durable Object or a service it called sees its client go away) and its timers cleared, and a subrequest or a timer it starts then never runs; they used to run on as if the client were there. A Durable Object's `request.signal` now follows its caller's only under its Worker's `enable_request_signal`, as on workerd. Calls through other bindings are not cancelled yet, nor is anything after a complete answer (docs/gaps.md).
- 2da9563: Queues on a bucket several nodes share (a fleet node's, celld's fleet or workerd's cluster) are wired as workerd v1.20261217.1 wires them when it joins a cluster (`cli/project.rs` `queues_services`): the Queues Worker gets `CLUSTERED`, so `queues.js` takes each node's process id as its instance id and a random shard seed per isolate. Each node's producers send to shards of their own, placed on that node by their first send, which deliver to that node's consumer, and a shard answering from another node moves the pick on to another shard. Before, every node sent to the one shard all nodes' fixed seed picked, owned by whichever node touched it first, which delivered every message to its own consumer. A node that is gone leaves its shards to the others, as before: their alarms fire on another node, which delivers what it left (statewalker/cellb.dev#539).
  
  In a cluster mixing CellB and workerd nodes, a project's KV namespaces, D1 databases, Queues shards and cron schedules are called as workerd v1.20261217.1 names them, classes of the bundled services' own Workers (`cli/project.rs`: `KVNamespace` of `<script>-kv`, `D1Database` of `<script>-d1`, `QueueShard` of `<script>-queues`, `Schedule` of `<script>-cron`), so a KV read, a D1 query or a queue send reaches the object whichever runtime's node leads it. Before, a CellB node named them as classes of the project's script (`workerd-state:kv:KVNamespace`), which workerd refused (`no clustered Durable Object class "workerd-state:kv:KVNamespace" in "<script>"`), and refused workerd's calls for them, so such a call failed until the object moved to a node of the caller's runtime. A call naming a Worker or class the node does not have now fails as workerd's (`Worker "<service>" not found`, `no clustered Durable Object class "<class>" in "<service>"`). A newer CellB node still answers the names CellB 0.30 used, but a 0.30 node refuses the new ones: upgrade a cluster's CellB nodes together, as moving 0.30's objects asks already (statewalker/cellb.dev#538).
  
  The threads of `startProjectShards` share one R2 store and one Cache API cache, kept by the main thread, which answers every thread over a port of its own, as a multithreaded workerd keeps its local `bucket` and cache services on its coordinator thread (`server/config.rs` `cluster_services`): in `files`' `services/r2/` and `cache/`, else in `<data>/r2/` and `<data>/cache/`, else in memory. Before, each thread kept its own (its memory, or `<data>/s<i>/files/r2/` and `cache/`), so with ingress going round robin a read through another thread than the put's missed, and without `data` the objects were gone at close. The stores and caches each thread kept move into the shared ones when the project starts: an R2 object with its bytes, headers, metadata, version, ETag and time (of a key several threads kept, the newest), an open multipart upload with its ID and parts, a cache entry unless the shared cache holds one for its key; a move cut short is finished at the next start (statewalker/cellb.dev#540, statewalker/cellb.dev#565).
  
  Moving CellB 0.30's R2 objects into a workerd cluster's layout (`r2/<bucket>/` → `v1/services/r2/<bucket>/`) no longer moves the `Cache-Control: no-cache` that CellB 0.29's own fetch added to its writes on S3 (one the Worker gave is kept), writes an object only while the node's lease holds (checked again after the write, the object then left in celld's layout too for the next owner), so a node that stalled past its lease no longer brings back an object the Worker deleted meanwhile, and aborts the multipart uploads CellB 0.30 left open in `r2-uploads/<bucket>/`, each named in a warning: workerd's engine cannot continue them, so complete them before upgrading or begin them again after (statewalker/cellb.dev#542).
  
  A browser's shards and tabs on one LTX store (`bucket: { ltx }`) keep KV's values over 64 KiB beside the cells, below `services/kv/` of the store's FilesApi, which the store serves to every runtime over it on a port of its own (`serveLtxStore` and the store worker answer it too). Before, each shard's KV Worker kept the values it wrote in its own files (`<name>-files-<shard>/kv/blobs/`), so a read through another shard failed (`KV GET failed: 500 Reading the value failed: 404`), and after a restart with other shards the values were not found. The values a shard kept there move in when it starts, each written where its key is free before it leaves (statewalker/cellb.dev#541).
  
  A browser's shards and tabs (`startProjectShards`, `joinProjectShards`) share one Cache API cache, the OPFS directory `<name>-cache` (`browserProjectRuntime`'s new `cacheDir`), as `workerd serve` keeps one per Worker for all its threads: each entry is used under its Web Lock (shared to match, exclusive to put or delete), and a match reads its head and body from one version of the entry's file. Before, each shard or tab kept its own (`<name>-files-<shard>/cache/`), so a request another shard served missed what this one stored; those entries move in when the shard starts. A body read while a put replaced its entry no longer comes back cut short with no error (OPFS cannot read a replaced file): the put now waits until the body was read (statewalker/cellb.dev#565).
  
  The nodes of a workerd cluster share one Cache API cache, CellB's (`cellb serve --bucket` in workerd's format, a browser host given `cluster`) and workerd's alike, as workerd v1.20261217.1 keeps its `<script>-cache` in a cluster (`server/services/cache-cluster.rs`, `cluster/logic/cache.rs`): each key is held by the node rendezvous hashing ranks first among the live nodes, the others ask it over the cluster port (`getEntrypoint("<script>-cache")` naming the sender as `forwardedBy`, workerd's `cf-cache-op`/`cf-cache-have`/`cf-cache-reply` messages) and keep its answer as a near copy for a lease, a put or delete is acknowledged once those leases ran out, a node serves its keys 25 s after it joined and stops as it leaves, and nothing is kept across a restart. Before, each node kept a cache of its own (in its data directory when it had one, kept across restarts), so a match served by another node missed what this one stored. The cache's times follow the node's `leaseTtlMs` (workerd's 20 s by default), as workerd's `unsafeTimeDivisor` divides both: give every node of a cluster the same lease. `cache.delete()` rejects (`Unable to delete cached response.`) when its outcome is unknown, as workerd's does: in a cluster, when the key's holder cannot be reached. The cluster's values are held in memory on a CellB node, where workerd spools them to files (statewalker/cellb.dev#564).
- 2da9563: WebSockets answer as `workerd serve` does. A `WebSocketPair` end throws a TypeError on `send()`
  before `accept()`; `send(Blob)` sends the Blob's bytes as a binary message, counted in
  `bufferedAmount` and kept in order with the other sends; `onopen`, `onmessage`, `onclose` and
  `onerror` are event handlers (`null` by default, kept at their first place among the listeners);
  `accept({ allowHalfOpen: true })` leaves an end CLOSING after the peer's close until it replies.
  `new WebSocket(url)` keeps `binaryType` to exactly `"blob"` or `"arraybuffer"` and throws
  workerd's TypeError on `send()` while CONNECTING (InvalidStateError with `pedantic_wpt`), and the
  `CloseEvent` global is workerd's (a USVString `reason`; Node gets one). A stub's `fetch()`
  answered with a WebSocket to a request without `Upgrade: websocket` rejects with workerd's
  TypeError. Nothing stored changes.
- 2da9563: `cellb serve` writes its answers on the wire as workerd serve's HTTP server does: a client that half-closes after its request gets the whole answer, then the end of the connection (it got none); the Worker's `Connection`, `Keep-Alive`, `TE`, `Trailer` and `Upgrade` headers are no longer passed on, so a `Connection: close` client gets `Connection: close` and the end of the connection after its answer, and a leaving node's `Connection: close` is no longer overridden; a body of known length (bytes, text, a Blob, a FormData, a `FixedLengthStream`'s, a `fetch()` answer with a `Content-Length`) goes with `Content-Length` and any other chunked (close-delimited to HTTP/1.0 clients), with workerd's rules for 204, 205, 304 and HEAD answers; no `Date` is added; an exception, `Response.error()` or a Worker that exports no `fetch()` is a bare `500 Internal Server Error` with `Connection: close`, and a body that fails drops the connection.
  
  An incoming request's `signal` now follows workerd's `enable_request_signal` (on from compatibility date 2026-11-17) and `request_signal_passthrough`: it aborts with `AbortError: The client has disconnected` when the client goes away before the handler is done (`cellb serve`, and page requests a browser host's ServiceWorker gives up on), and a subrequest made with the request takes it only with `request_signal_passthrough`. Both flags are honoured by date and flag, and no longer reported as unsupported. `createCellRuntime` takes them as `requestSignal: { enabled, passthrough }`.
- 2da9563: What crosses a Worker boundary is now `workerd serve`'s (statewalker/cellb.dev#274):
  
  - A response without a status text leaves with workerd's reason phrase: the status line reads `404 Not Found`, `299 Successful` or `599 Server Error` (workerd's phrase for a status it knows, else the status's class), where Node wrote `unknown` for a status it does not know; one set to "" is sent empty (`HTTP/1.1 404 `). A caller across a Worker boundary (`ctx.exports`, a service binding, a Durable Object's stub, the Worker Loader, `env.ASSETS.fetch()`) reads that phrase as `statusText`, the request's URL as `url`, and no `cf`. A Request or Response passed over RPC keeps its status text (an empty one too) and loses its URL, as on workerd.
  - `ctx.exports.default` is the default export's entrypoint (an object with methods, or a `WorkerEntrypoint` class), first in `ctx.exports`, which lists the exports in workerd's order; a loaded Worker's too, whose plain-object entrypoints now get `ctx.exports`. RPC to a plain object's methods is checked as workerd checks it: a method takes `(arg, env, ctx)` and exactly one argument from the caller, own properties only, and `fetch`, `alarm`, `connect`, the `webSocket*` handlers, `dup` and `constructor` are refused, with workerd's messages.
  - Worker code cannot change the headers of an incoming request (a fetch handler's, a Durable Object's, an entrypoint's) or of a response it received (from `fetch()`, a stub, an entrypoint, the assets binding, `Response.redirect()`): `set()`, `append()` and `delete()` throw `TypeError: Can't modify immutable headers.`, also on a `clone()`. Copies (`new Request(req)`, `new Response(body, res)`, `new Headers(h)`) can be changed, and so can `Response.error()`'s headers, as on workerd.
  
  Nothing stored changes.

### Patch Changes

- 2da9563: A static asset's ETag is now `workerd serve`'s: `"<hash of the path>-<size>-<mtime in ns>"` in hex (services/assets/mod.rs: Rust's `DefaultHasher`, SipHash-1-3, of the path, then the file's size and modification time). Node projects take the mtime from the files, to the nanosecond; projects read from a FilesApi (the browser) from its milliseconds. A file dated before 1970 hashes its time as 0, as workerd's does. A file CellB has no mtime for (bytes given without one) keeps the SHA-256 of its bytes. `AssetFiles` values may now be `{ bytes, modified }` as well as bytes (`assetBytes()` reads either); `readAssetDirectory` returns `{ bytes, modified }`. Nothing stored changes.
- a981a76: `cellb build` leaves the files `.assetsignore` lists out of the folder it writes, as `wrangler
  deploy` does not upload them (its patterns match as wrangler's do): a static host that serves the
  folder would have published them (statewalker/cellb.dev#656).
- 2da9563: In a browser without AsyncContext (Chromium), Durable Objects now answer as workerd serve (and as CellB in Node) where it matters to the workerd tests:
  a SQL cursor used by another Durable Object's event is refused ("Cannot perform I/O on behalf of a different Durable Object") while that event runs synchronously, and a `scheduler.wait()` set in an event before `blockConcurrencyWhile()` waits for the section to end, while one set in the section's callback fires (`scheduler` of browser bundles and sites is now gated). A project on a site sees every name of `cloudflare:workers` (`restore`, `RpcStub`, `RpcPromise`, `RpcProperty`, `ServiceStub`, `Span`, `tracing`) through a namespace import too.
- 2da9563: A Worker Loader's `commonJsModule` now loads in a page whose Content Security Policy has no `'unsafe-eval'` (statewalker/cellb.dev#274). As on workerd, CellB runs a CommonJS module as a sloppy-mode function of `module`, `exports` and `require`, which only `new Function` builds from source; where the realm building the module refuses that, the module's code becomes the body of a strict-mode function in the generated ES module instead. Nearly every CommonJS module runs so unchanged (`this` at the top level is still `module.exports`); one strict mode cannot parse (`with`, an octal literal, `await` as a name) throws `EvalError` saying it needs `'unsafe-eval'`, and one that relies on sloppy mode at run time (assigning an undeclared name, `this` of a plain call) behaves as in strict mode. Where `new Function` works, as on Node, nothing changes.
- 2da9563: `ctx.exports` holds Workflows as workerd does (statewalker/cellb.dev#533): a `WorkflowEntrypoint` class is there only when a Workflow is declared of it, and then as a binding of that Workflow (an object of its own, with `env`'s methods, not `env`'s object), after the `WorkerEntrypoint` classes; a `WorkflowEntrypoint` class no Workflow is declared of has no entry. The classes of the services the host runs beside the Worker (KV, D1, Queues, cron and the Workflows engine's `miniflare-workflows-<name>`) are no longer in `ctx.exports`. A Workflow binding is a `WorkflowImpl` (`[object WrappedBinding]`), its instances `InstanceImpl`, as workerd names them. `createCellRuntime` takes `exportedModule` (the module `ctx.exports` is made of, when `worker` also holds the host's classes) and `workflowExports`. Nothing stored changes.
  
  A Fetcher's `fetch()` follows redirects as workerd's does (statewalker/cellb.dev#532): through `ctx.exports`, a service binding, a Durable Object's or a facet's stub, `env.ASSETS` and a loaded Worker's entrypoint, a `301`, `302`, `303`, `307` or `308` with a `Location` the other side answers is followed through the same Fetcher, as the request's `redirect` mode asks, where CellB handed it back. workerd's rules apply: a `303` (or a `301` or `302` after a `POST`) becomes a `GET` without a body, another redirect sends the body again (a stream body is refused with workerd's one-time-use body error), at most 20 redirects (`Too many redirects.`), the `Location` resolved as the URL standard does (`Invalid Location header; unable to follow redirect.`), `Authorization` dropped on a redirect to another origin from compatibility date 2025-09-01, the answer's `url` the last URL and `redirected` true, a HEAD request's answer without a body. A request a Worker receives reads `redirect: "manual"`, as on workerd, so passing it on does not follow twice. `Request`'s `redirect` is checked as workerd's: `"follow"` and `"manual"` in any case, `"error"` refused unless the project sets `fetch_redirect_error`; that flag, `no_fetch_redirect_error`, `strip_authorization_on_cross_origin_redirect` and `retain_authorization_on_cross_origin_redirect` are no longer reported as unsupported. `createCellRuntime` takes `redirects` (`redirectPolicyOf(compatibilityDate, flags)`). Nothing stored changes.
  
  What else crosses a Fetcher is workerd's too. A container port's `fetch()` follows redirects as the other Fetchers do. The request's `AbortSignal`: aborted before the call, the fetch rejects with its very reason; aborted while it waits, while a redirect drains, between hops or while the answer's body is read, it rejects with workerd's copy of the reason (`retryable` when the signal aborted without a reason or timed out), where CellB went on. Empty values of the headers workerd indexes are dropped, both ways. A body goes with `content-length` when its length is known (bytes, text, a Blob, a Response's body made from them) and `transfer-encoding: chunked` otherwise. `new Request("http://user:pass@host/")` works and keeps the credentials in `url`, which the Fetcher and the global `fetch()` do not send; the answer's `url` keeps them. On Node, a Worker's global `fetch()` of a request it received hands the origin's redirect back. `AbortController` and `AbortSignal` give workerd's reasons (`AbortError: The operation was aborted`, `TimeoutError: The operation was aborted due to timeout`). A loaded Worker's call through its loader's Fetcher keeps the answer's `url` and `redirected` across the isolate's port. A second Workflow of one class, and two different Workflows of one name, are reported as unsupported with workerd serve's words, the first kept. A D1 binding reads as `[object WrappedBinding]`. In a browser, Worker code's Body methods (`text()`, `json()`, `arrayBuffer()`, `bytes()`, `blob()`, `formData()`) reject with the error of a body stream that fails, as workerd's do, where Chromium's gave `TypeError: Failed to fetch`, and the `Request` global keeps the `Content-Length` and `Transfer-Encoding` a Worker gives, which a browser's `new Request()` drops. An answer the far side made with `encodeBody: "manual"` and `Content-Encoding: gzip` or `br` is read decoded through a Fetcher, as on workerd, and `cellb serve` sends it on as it came, with its length, where the caller read the encoded bytes and the server compressed them a second time (statewalker/cellb.dev#574). Nothing stored changes.
- 2da9563: Checked against workerd 1.20261217.1. The Workflows engine (`/workerd/workflows.js`, vendored unchanged) is now workerd 1.20261217.1's, where 0.30.0 shipped 1.20261207.1's. In a cluster with workerd 1.20261217.1, calls from a workerd object to a CellB object no longer fail with "Network connection lost" after the first one on a peer session: the JS RPC session stays open while its call runs. Calls between nodes carry the object's name, an empty one too, and an object a peer's call opens takes it as `ctx.id.name` when it hashes to the object's id, as workerd does. OpenTelemetry export follows workerd 1.20261217.1: `url.full`, `url.scheme`, `server.address`, `server.port`, `url.path` and `url.query` are set where the URL is tagged (the root fetch span and each `fetch` span), an error span's status carries no message, and an uncaught exception's `exception.message` and `exception.stacktrace` are left out when empty (an object without a message reads `#<Object>`).
- 2da9563: A call into a `WorkerEntrypoint` (`ctx.exports.X.method()`, a loaded Worker's `getEntrypoint()`) now hands its caller the error as workerd does: the standard error type, message, stack and cause, without the error's other own properties (a `code`), as Durable Object stubs already did. A loaded Worker's modules follow workerd's Worker Loader: a `data` module is an `ArrayBuffer` default export (it was refused, as celld refuses it) and a compiled `WebAssembly.Module` may be given as a module itself; code workerd refuses is refused with its `TypeError`s: no modules, a module given as a string whose name ends in neither `.js` nor `.py` (for `.ts`, `.tsx` and `.jsx`, with workerd's hint to bundle them first; CellB still runs no Python), an object naming no kind or more than one, `data` that is no buffer. Nothing stored changes.
  
  In a browser, two fixes for code a Worker Loader runs in its own isolate: a deleted facet of its classes starts empty again in workerd's storage format (it kept its data where no log was kept, as its files are the isolate's own), and an exception nothing awaits (a timer's, `ctx.abort()` called from one) stays in the isolate, reported there, as on Node and workerd; it reached the page or worker that loaded the project as that realm's own uncaught error.
- a981a76: `cellb build` and the bundle compiler read wrangler's `keep_names` (`bundleWorkerForBrowser`:
  `keepNames`). With `false`, a function whose source the Worker sends to a page no longer calls a
  `__name` helper the page does not have (statewalker/cellb.dev#653).
- a981a76: `node:os` in a browser bundle has every export workerd's has: `constants` (Linux's values),
  `availableParallelism`, `getPriority`, `setPriority`, `machine`, `userInfo` and `version`. A Worker
  that imported one by name did not build (statewalker/cellb.dev#652).
- a981a76: A page's request through the ServiceWorker reaches the Worker with the `Origin`, `Referer` and
  `Sec-Fetch-Site` a browser sends on the wire, and a page's WebSocket with its `Origin`. Workers that
  refuse cross-site writes refused their own page's (statewalker/cellb.dev#654). A form another site
  posts keeps that site's `Origin`.
- 2da9563: A fleet bucket kept as files (`filesApiObjectStore`, the browser's OPFS bucket) stores every key workerd serve stores: a key with an empty segment (the empty key, `a//b`, `a/`), a segment too long for a file name, or both a file and a directory (`a` and `a/b`) is kept at `.cellb-keys/<hex>~` and round-trips through put, get, list and delete, where it was refused or lost before (Fixes statewalker/cellb.dev#509). Every other key keeps its file, so existing buckets read as before; deleting a key no longer removes a directory of other keys of that name.
- 2da9563: R2 on workerd's engine: the store's lock now excludes every runtime over the store, as `workerd serve`'s file lock does, not only the calls of one instance: a Web Lock in browsers (tabs and workers of the origin), an exclusively created lock file `r2/tmp/lock` on Node (processes and shards over one data directory), taken over when its holder is gone (Fixes statewalker/cellb.dev#519). Nothing stored changes: the file exists only while the lock is held.
- 2da9563: A call on a stub over an `RpcTarget` (or a function) now runs in the Durable Object that sent it, as
  workerd re-enters the I/O context a target was sent from: a target a Durable Object returns, or
  passes as an argument, reads that object's SQL cursors whichever object calls it, instead of
  failing with "Cannot perform I/O on behalf of a different Durable Object".
- 94631a8: In a browser, WebCrypto takes an algorithm's `undefined` members as absent, as workerd and Node.js
  do: AES-GCM's `additionalData` and `tagLength`, RSA-OAEP's `label`, HMAC's `length`. Chromium
  refused them, so a Worker that encrypts with `additionalData: undefined` failed only there
  (statewalker/cellb.dev#655).
- 2da9563: `cellb serve` answers a few more things on the wire as `workerd serve` does. A fleet node's `close()` now drains as workerd serve on SIGTERM, in both storage formats: no new connection, the idle ones closed, the requests in flight answered with `Connection: close`, an answer already streaming finished, each connection ended after its answer, an open WebSocket kept until it closes, all within `drainMs` (a workerd-format node used to drop every request in flight). A WebSocket upgrade the Worker answers with anything but its 101 gets that answer as any other (its status text, headers and body), on a connection that goes on serving, where it was `HTTP/1.1 <status> Error`; an exception there is workerd's bare `500`, without its message; and only `Upgrade: websocket` is an upgrade (`Upgrade: h2c` is a plain request, its headers as the client sent them). A Worker's 101 carries its own headers, and its `Sec-WebSocket-Protocol` is the subprotocol it chose (or none), never the first the client offered. A body whose Response says `Content-Encoding: gzip` (exactly) or `br` now goes compressed, as workerd's `encodeBody: "automatic"` sends it (a `fetch()` answer the origin sent gzipped used to go out decoded, still labelled gzip), and `encodeBody: "manual"` sends it as it is. An R2 object's body and a KV value read as a stream go with `Content-Length`. Nothing stored changes.

## 0.30.0

### Minor Changes

- 7ab9010: Workflows run workerd's own engine (`/workerd/workflows.js` from workerd 1.20261207.1, vendored unchanged) in place of celld's, wired as `workerd serve` wires a wrangler project's `workflows`, and answer as `workerd serve` does: retries with workerd's default backoff, durations, rollbacks, `sensitive` outputs, stream results, `subscribe()`, `limits.steps` and `default_retention`. Worker code can import `NonRetryableError` from `cloudflare:workflows`. An instance's state is now workerd's records: instances started by an earlier cellb, or by celld, are not continued, and instances no longer move between celld and cellb. Before upgrading, let running or sleeping instances finish, or terminate them; to roll back, return to the previous `@statewalker/cellb`, which does not read instances started by this one ([Upgrading](https://github.com/statewalker/cellb.dev/blob/main/packages/cellb/docs/services/workflows.md#upgrading-from-an-earlier-cellb)). A Durable Object namespace can give its objects a `ctx.props` and an `env` of their own, and `ctx.abort(reason)` fails the calling event with an `Error` whose message is the reason.

### Patch Changes

- 080ac8a: Loaded code (Worker Loader) that imports `cloudflare:workers` by a computed specifier (`await import(name)`) gets its own module, with the `env` its `WorkerCode` gave, as on workerd: on Node (in the Worker's realm and in an isolate, `cloudflare:workflows` too) and in the browser. It failed with Node's "Received protocol 'cloudflare:'" before.
- c5ad03b: A facet aborted with `ctx.facets.abort()` and asked for again with a new class now runs the new class over the same storage, as workerd does, for local and isolated (loaded) classes alike; stubs from before the abort fail. In the browser, a loaded worker's module that imports a bare specifier (`@scope/pkg`, or `part.js` from a sibling module) now links to the module of that name in its modules map.

## 0.29.0

### Minor Changes

- 8dd3371: `ctx.container.start({ capabilities: { files, fetch, rpc } })` takes the light container's capabilities (statewalker/statewalker-root#424): `files` as FilesApi mounts (the engine port's new `ContainerSpec.volumes`, mounted by engines that say so with `ContainerEngine.volumes`), `fetch` as the intercepts of all HTTP and HTTPS, `rpc` as services called at one intercepted hostname (`CAPABILITIES_HOST`, `capabilities.internal`). Without `fetch` there is no network, and `enableInternet` is refused with capabilities. Outside Cloudflare's API: `ctx.container.capabilities` lists what the engine can map.

### Patch Changes

- 8303f74: Cells on OPFS write fewer, larger chunks (statewalker/cellb.dev#483): adjacent writes SQLite makes one after another to a pool file reach it as one access-handle write. In a private window or a test browser's context each such call is a round trip of 0.4–1 ms whatever its size, and a commit wrote its journal records (three writes each) and pages one by one: the FSM explorer's tests made about 5× fewer calls. Writes still reach the file in SQLite's order, before any other call on the pool and before the code yields.
- 8303f74: A fresh realm starts faster (statewalker/cellb.dev#483): an isolate no longer parses a loaded module with acorn when its text cannot call `import()` (acorn's first use cost each new isolate tens of ms), and an asset's ETag is its SHA-256 from WebCrypto (noble's JS only where there is no `crypto.subtle`), which took a tab's new shard 40–50 ms for an app's bundle. `createAssets(…).route` now answers a promise.

## 0.28.0

### Minor Changes

- 9ca4d68: `ctx.container` gets Cloudflare's outbound intercepts: `interceptOutboundHttp(addr, fetcher)`, `interceptAllOutboundHttp(fetcher)` and `interceptOutboundHttps(addr, fetcher)`. The container engine port carries them, as `ContainerSpec.intercepts` and `ContainerHandle.intercept()`. A container whose engine cannot intercept fails to start while intercepts are registered, instead of running unfenced. The engines are in `@statewalker/cellb-containers` (statewalker/cellb.dev#239).

## 0.27.0

### Minor Changes

- 900dec9: `ctx.container` can start from an app image (statewalker/statewalker-root#817): `ContainerSpec` gains `image`, the commit id of an image whose layers are git commits, and `cellb.containers.<class>` takes `image` (with `packages` now optional). An engine that knows images (`imageContainerEngine` in `@statewalker/cellb-containers`) mounts the image's files read-only at its `mountPath` and starts its `entrypoint` followed by its `cmd`; the others refuse a spec with an `image`.
- bf135bf: An unmodified app served by a root project in a browser tab opens WebSockets to it (statewalker/statewalker-root#778). `installProjectRouter({ root: { pageScript } })` inserts a script into the project's HTML pages that routes the page's same-origin sockets through the ServiceWorker, which cannot intercept the network's. The script is the package's `dist/page-websocket.global.js` (`@statewalker/cellb/page-websocket.global.js`); `@statewalker/cellb/page` exports `installPageWebSocket` for pages that install it themselves.
- c9d5467: The Workers globals are read through the global object too, as on workerd: `globalThis.WebSocketPair`, `self.Response`, and the others in a bundle are the substituted globals (#458). `loadProject` passes `closeGraceMs` to the project's runtime (#459). A Worker Loader keeps one isolate started ahead, so a new loaded Worker does not wait for one to boot (#460).

### Patch Changes

- bbc5e4d: A project starts faster in a browser tab (statewalker/cellb.dev#468): about 190 ms of its ~0.86 s start on a fresh origin. `browserProjectRuntime` starts its OPFS pool with 16 slots, `sahpoolOpener`'s default, instead of 64. The pool still grows as cells open, ahead of need. The record of class migrations is written in one transaction, its schema included, so a fresh project commits once instead of five times.
- ea49718: Loaded Workers start faster on Node (statewalker/cellb.dev#463). The published package ships the isolate threads' entry already bundled (`dist/isolate/node-entry.bundle.mjs`), so a project no longer runs esbuild at every start. A loaded Worker's prepared code is cached by its modules: in memory, and from the published package on disk, in the user's own cache (`$XDG_CACHE_HOME` or `~/.cache`, then `cellb/prepared/<BUILD_ID>/`, created for the user alone and not used if another user could write to it), except code with wasm modules. A load of code prepared before skips the module analysis and the bundle. A Worker Loader keeps more spare isolates booting through a burst of loads (two, then one more per load of the burst, up to `maxSpares`, default 4), so loads one after another no longer wait for a thread to boot.

## 0.26.0

### Minor Changes

- 7193fe5: **Breaking: the fragment host routes no URL path; routing is the client's Worker, as on workerd** (#447). Before, CellB answered `/fragments/{id}/…`, `/runtimes/<user>/<name>/…` (0.25.0) and `/peers/{peerId}/…` itself, so the same client code saw other URLs on CellB than on workerd.
  
  - **Ingress.** `createFragmentHost({ ingress })` (Node, Bun) and `joinFragmentShards({ name, ingress })` (browser) name the fragment whose Worker takes every request, with its URL unchanged, as a workerd socket names a service. That Worker reaches the other fragments through service bindings and their objects through `getByName`. Without an ingress, a request answers 404; while it is disabled, 503. The same fixtures answer alike on real workerd, CellB on Node and Bun, and in Chromium.
  - **No anchor Durable Object.** A fragment needs no `FRAGMENT` binding. A service binding runs its target in the caller's runtime (every browser shard holds every fragment), so `fetch` with a WebSocket upgrade also works through a binding between browser shards.
  - **Links between hosts.** A route is the other host's link endpoint, `{ host: "url:<endpoint>" }`, at whatever path the embedder mounts `serveLink`; the fragment travels in a header. `serveLink` answers service calls only.
  - **Browser.** The ServiceWorker router has no fragment, runtime or peer paths. The pool is a project of the router under the `name` the pages give it (its root project gives exactly workerd's URLs), and the router answers 404/503 for the pool's ingress from the tabs' tables. The fragments' OPFS storage keeps its names, so existing data is found again.
  - **Removed:** `appRuntime`, `peerId`, `remote.peers`, `peer:` routes, `joinFragmentShards`' `basePath`, `peerId`, `peers` and `appRuntime`, `AddFragmentOptions` (`entry`), `HostedFragment.entry`, and the exports `FRAGMENTS_PREFIX`, `FRAGMENT_BINDING`, `RUNTIMES_PREFIX`, `runtimePath` and `AppRuntimeRoute`.

## 0.25.0

### Minor Changes

- 258a032: **Idle Durable Objects hibernate by default** (#435), as workerd evicts them. An object idle for 10 s (`DEFAULT_HIBERNATE_AFTER_MS`, workerd's idle timeout) loses its instance and its in-memory state. Its KV and SQL storage, its alarms and its hibernatable WebSockets stay, and the next request, alarm or socket message constructs the class again, with `blockConcurrencyWhile` in the constructor respected. RPC stubs that other objects hold keep working across eviction.
  
  - **Turning it off or tuning it.** `hibernateAfterMs` takes a number of ms, or `false` to keep objects in memory until `close()` (the behaviour before this version). It is accepted by `createCellRuntime` and now also by `loadProject` (`LoadProjectOptions.hibernateAfterMs`, on Node and in browsers).
  - **Fix: a streaming response keeps its object in memory.** Before this change, an object could be hibernated while a response body it returned was still being written, so the next request built a second instance beside the one still writing. The object now stays in memory until the body ends, is cancelled, or is dropped unread. An event in flight (an alarm handler too) and a standard (`accept()`ed) WebSocket also still keep it in memory.
  - **Idle time follows the runtime's `clock`**, so a test clock drives the sweep.
  - **Known gap:** timers and requests an object leaves running after its event returns do not keep it in memory (`docs/gaps.md`).
- 40b0428: **App runtimes at `/runtimes/<user>/<name>/` in the fragment host** (#443). A new `appRuntime: { fragment, binding }` option of `createFragmentHost` (Node and Bun) and of `joinFragmentShards` (browser) names the app-runtime class, a Durable Object binding of one of the host's fragments. A request to `/runtimes/<user>/<name>/{path}`, HTTP or a WebSocket upgrade, then goes straight to `idFromName("<user>/<name>")` of that class at `/{path}`, with no router Durable Object in between.
  
  - **Nothing else is reachable there.** The name is always two decoded path segments. An empty segment, `..`, an escaped `/`, a host without `appRuntime`, or a binding the fragment does not declare answers 404. While the fragment is disabled, the route answers 503.
  - **In a browser**, the ServiceWorker's router sends `<basePath>runtimes/…` to the fragment host's shard pool, so no project of the router may be named `runtimes`.
  - New exports from `@statewalker/cellb/node`: `RUNTIMES_PREFIX`, `runtimePath` and the `AppRuntimeRoute` type.

### Patch Changes

- 3426c7f: Facets of Worker Loader classes keep their data across restarts on Node and Bun (#438). With a data directory (`loadProject(dir, { data })`, `createFragmentHost({ data })`, a sharded project's `data`), the isolate stores each loaded facet's SQLite there, named by the parent's facet key as the project's own facets are (`<Class>_<id>_facets_<segment>.sqlite`). Before, these files were temporary and were lost when the process restarted. A `deleted_classes` migration now also deletes the facet files of the deleted class's objects, and closing a project on Node waits until the threads of its loaded Workers have ended.

## 0.24.2

### Patch Changes

- 476ad1f: Browser Run: `browser.close()` ends the caller's session only, as on Cloudflare. The binding answers `Browser.close` itself instead of passing it to the engine, so a Chrome endpoint shared by every session no longer quits after the first `browser.close()`; ending a session closes the targets and browser contexts it created.
- 0b12165: Two browser fixes, found by the Flue example's Chromium suite on CellB 0.23 (statewalker/cellb.dev#396):
  
  - **The OPFS pool no longer hangs when one slot never comes.** A growth step asked for 16 slots at once and waited for all of them. In Chromium one `createSyncAccessHandle` could stay pending for good, and every cell waiting for room waited with it, so 32 concurrent Flue conversations hung (from 0.21.0, when the project's migrations record started shifting the pool's timing). Slot requests are now tracked one by one, at most 16 slots at a time, and slots already asked for count toward what a waiter needs; a waiter goes on as soon as the slots it needs are there, and a request still pending after 30 s stops counting, costing only its own slot. A pool that cannot grow (requests failing or adding nothing) stops asking, and the open fails with "SAH pool is full" as before.
  - **A browser tab is no longer taken for Node 22.** CellB warned in every tab that "AsyncLocalStorage runs on async_hooks in this Node (v22.0.0)" (from 0.17.0), because its own browser `node:process`, and unenv's, report `versions.node`. Only real Node, with `process.release.name === "node"`, is now checked for async_hooks.

## 0.24.1

### Patch Changes

- 6ab8d55: Structured clone and RPC now accept typed array subclasses such as Node's `Buffer`, cloning them as their base typed array as V8 does, instead of failing with "Buffer could not be cloned".

## 0.24.0

### Minor Changes

- 88774e7: Browser Run: the `browser` binding (`env.BROWSER`) on a CDP browser endpoint the host names, such as Kitesurf's `/devtools/browser`. `@cloudflare/puppeteer` runs unchanged (`launch`, `acquire`/`connect`, `sessions`, `history`, `limits`, screenshots and PDFs), and the binding's RPC methods are provided. Without the host's `browser` option the binding is still reported unsupported.
- 28e95f3: **Persistent stubs** (#393), as workerd's `allow_irrevocable_stub_storage` provides them. `ctx.restore(params)`, in a Durable Object with a `[restore](params)` method (`import { restore } from "cloudflare:workers"`), returns a stub that can be passed over RPC and kept in Durable Object storage.
  
  - A call on the stub reaches the target `[restore](params)` returns. `[restore]` runs once per stub, on its first call.
  - A stub read back from storage restores again, after a restart too, waking the object if it is not running.
  - `params` may hold other persistent stubs.
  
  Cloudflare OS builds its gadget hooks this way. A facet's persistent stub works while it is live, but cannot be stored.

## 0.23.0

### Minor Changes

- b5a7e32: The Images binding (`env.IMAGES`, wrangler `images: { binding }`), as workerd's: `info()` reads the image's header on every host; `input().transform().output()` resizes, rotates, flips and re-encodes with `OffscreenCanvas` in a browser tab and with sharp (a new optional peer dependency) in Node, as `wrangler dev` does. Errors are workerd's `ImagesError`s (`IMAGES_TRANSFORM_ERROR 9412: …` for bytes that are not an image). Astro's Cloudflare adapter declares this binding by default for its `/_image` endpoint, so EmDash 1.7.1 and other Astro sites load with nothing unsupported (statewalker/cellb.dev#396).
- 0eb0158: OTLP traces and logs, as workerd exports them: `createTelemetry` (or `CellRuntimeOptions.telemetry`) traces every invocation (fetch, RPC, alarm, cron, queue) and its `fetch` subrequests and Durable Object calls, and puts `console.*` calls in its logs. The requests match workerd 1.20261207's byte for byte (OTLP/HTTP protobuf or JSON). `cellb serve` reads workerd's variables: `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_PROTOCOL` and `OTEL_TRACES_SAMPLER_ARG` send them to a collector. `WORKERD_OTEL=1` writes gzipped NDJSON rows under the bucket's `services/telemetry/`, as a workerd cluster's telemetry Worker writes them.
- 0eb0158: The workerd-format bucket follows workerd 1.20261207: an object's leader record is `v1/do/<namespace>/<actor>/leader.json` (it was `own.json`, same fields), so CellB and workerd 1.20261207 nodes share a cluster. Buckets written by CellB 0.17 to 0.22 keep their data: with no `leader.json`, a node takes the object over from its `own.json` (refused while a live node holds it) and advances that record too, so a node still on an older CellB sees the object was taken over. Upgrade every node of a cluster together: an older node reads only `own.json`, and workerd 1.20261207 reads none of it (objects only a 1.20261129 workerd wrote start empty there).

### Patch Changes

- 788a16e: Documentation only: one-line doc comments on the main exports (`createCellRuntime`, `loadNodeProject`, `startFleetNode`, the object stores and others), and the internal plan ids taken out of doc comments. The README's "How to use it" section is shorter, and its links point to public pages.
- 0eb0158: A Python Worker (a `.py` main) is refused with a message that says CellB does not run Python Workers and that Python runs in a container class, instead of a bundler error. workerd runs them from config.capnp only.

## 0.22.0

### Minor Changes

- bdc5428: Migrate a Workers project's Durable Objects from Cloudflare while it serves, with Rivet's `@rivet-dev/durable-object-migrator`.
  
  - **Lazy copy.** Run `cellb serve --migrate-from <workers.dev URL>` (with `WORKER_MIGRATOR_TOKEN`), or pass `migrateFrom` to `startFleetNode`. Each named object then copies itself, before its first construction, from the Worker wrapped with the migrator: its SQL tables, KV values and pending alarm.
  - **Backfill.** `cellb migrate backfill` and `cloudflareBackfill()` copy the objects nobody requested.
  - **New runtime option.** `seedCell` (with `cloudflareImport()`) fills a cell before its object's first construction.
  - **New runtime method.** `runtime.openObject(binding, id)` opens one object on a node.
  
  See `docs/migrate-from-cloudflare.md`.
- 74c95d7: Gaps found running Cloudflare OS on CellB:
  
  - **`cloudflare:workers` exports `RpcStub`, `RpcPromise`, `RpcProperty`, `ServiceStub`, `restore` and `tracing`** (#385), on Node and in browser bundles. capnweb reads the stub classes from there to pass the runtime's stubs, a Durable Object stub included, through a session. `tracing` runs spans that record nothing.
  - **`ctx.exports.<Class>` is a namespace for every class a migration creates** (#386), with or without a `durable_objects` binding, as on workerd. A binding to the class reaches the same objects, and an unbound class gets no name in `env`.
  - **`version_metadata` is supported** (#388): each load gets a new version id and its load time. `allow_irrevocable_stub_storage` and `global_fetch_strictly_public` are accepted. The second is not enforced, so `fetch` still reaches private addresses, as in local development. Browser Run (`browser`) is still reported unsupported.

### Patch Changes

- 174a7fd: RPC within one runtime behaves more like workerd, so Cloudflare OS runs on CellB:
  
  - **Callbacks and RpcTargets arrive as stubs.** A function or an `RpcTarget` passed in a call (Durable Object, service binding, `ctx.exports`), or returned from one, reaches the other side as a stub over it. The stub has `dup()` and `[Symbol.dispose]`, and its calls return promises.
  - **capnweb recognises CellB's stubs.** Durable Object stubs and stubs of objects report `RpcStub.prototype`, which capnweb uses to pass a stub on to the browser.
  - **Worker Loader traces name the call.** A Tail Worker's trace of an RPC call now has `event: { rpcMethod }`.
  
  (#387)
- 413568f: More of workerd's RPC behaviour within one runtime, found by running Cloudflare OS's frontend on CellB:
  
  - **Stubs of other RPC systems keep their own dup.** A stub over another RPC system's stub (capnweb's: a callable RpcTarget with its own `dup()` and `[Symbol.dispose]`) takes a dup of it when the callee calls `dup()`. That dup is disposed with the stub's last handle, as on workerd since `rpc_params_dup_stubs`, so the caller can dispose its copy once the call returns.
  - **Methods are called through `Reflect.apply`.** A method called through a stub no longer uses its `apply` property. A capnweb stub's method reads `apply` as a remote property.
  - **Callable RpcTargets report `RpcStub.prototype`.** A stub of a callable RpcTarget (capnweb's stubs are callable) now has workerd's `RpcStub.prototype`, as other stubs of objects do.
  
  (#387 follow-up)

## 0.21.1

### Patch Changes

- 2c4ffa8: Browser fragment host: once `disable(id)` resolves, a request to the fragment answers 503, never a shard's 404 (statewalker/cellb.dev#362). `disable` lets the shards go only after the ServiceWorker acknowledged the table (it sends it again, and fails after 15 s, keeping the fragment running); a shard answers 503 for a fragment it unloaded on a disable; a restarted router with no table yet waits for the tabs' tables, and answers 503 rather than dispatching.

## 0.21.0

### Minor Changes

- 36ab1d8: The browser fragment host (`joinFragmentShards`) gets the hand-over Node's fragment host has: `exportData(id, { handOver })` reads a disabled fragment's cells from every shard's pool, `importData(id, files, { overwrite })` writes them into the shards that own them, and a handed-over fragment runs in no tab, now or after a reload, until `reactivate(id)` or `remove(id, { withData: true })`.
- dfeebf3: Durable Object class migrations are applied as on Cloudflare (#182). `renamed_classes` keeps every object of a class, with its storage, under the new name, and names keep reaching the same ids. `deleted_classes` deletes the class's objects (their files on Node; a store that cannot delete them reports it in `unsupported`), and a binding to a deleted class is refused. Each tag is applied once per project and recorded with the project's data (`__cellb/migrations`), so restarts and reloads do not apply it again.
  
  Migration note: this changes stored data and does not run backwards. A project that already renamed a class while CellB reported `renamed_classes` as unsupported wrote its new objects under the new name. After this release, the new name reaches the objects of the old one instead.
  
  A project whose config already lists `deleted_classes` (which CellB used to report as kept) has that class's data deleted at its first start after upgrading. A host whose cells live in a bucket keeps no record across starts, so it needs every renaming or deleting migration kept in the config, and reports this in `unsupported`.

## 0.20.3

### Patch Changes

- 69e2c64: `migrations[].deleted_classes` in `wrangler.jsonc` is reported in `createProjectRuntime(...).unsupported` instead of being silently ignored: CellB keeps the class's objects and storage, where Cloudflare deletes them.

## 0.20.2

### Patch Changes

- 5a966de: `SqlStorageCursor` gains `close()` and `[Symbol.dispose]()`. A cursor that has started stepping and is neither read to the end nor closed holds its statement open, as in workerd and celld: a `DROP TABLE` or `DROP INDEX` meanwhile fails with `SQL error: step SQL cursor: database table is locked`.

## 0.20.1

### Patch Changes

- 276aae4: An `RpcTarget` returned by a JS-RPC call reaches the caller as a stub over it, as on workerd, with `dup()` and `[Symbol.dispose]()`. Before, the caller got the object itself (statewalker/cellb.dev#282).

## 0.20.0

### Minor Changes

- fbc5ce5: workerd's RPC globals in the realm that runs a project (statewalker/cellb.dev#282):
  - **`new RpcStub(target)`** wraps an `RpcTarget`, a plain object, a function or a Proxy. Calls return RpcPromises, `dup()` gives another handle, and `[Symbol.dispose]()` releases a handle; later calls on it reject with "RPC stub used after being disposed." The target's own dispose runs once the last handle is released.
  - **`instanceof`:** `RpcStub`, `RpcPromise`, `RpcProperty` and `ServiceStub` answer it for CellB's own stubs, their calls, their methods and service bindings.
  
  Within one realm, passing an RpcStub in a call does not yet move its ownership (docs/gaps.md).

## 0.19.0

### Minor Changes

- 772855a: workerd's own globals in the realm that runs a project (statewalker/cellb.dev#282):
  - `FixedLengthStream`;
  - `crypto.DigestStream` (the SHA family);
  - `Cloudflare.compatibilityFlags`, per realm;
  - `IdentityTransformStream`, everywhere and not only for Miniflare's code.
  
  A `cloudflare:sockets` module also lets code that imports it load; its `connect()` throws, since CellB opens no raw sockets.
  
  The runner of the vendored workerd tests now runs them only for its own requests, so a test that calls its own default `fetch` reaches it.

## 0.18.0

### Minor Changes

- 906a13c: `hostDescription()`: a JSON document of what a CellB host supports, for the fragment platform's `/.well-known/host.json` (statewalker/cellb.dev#198, docs/host-description.md). It lists the binding kinds supported or not (with what a host-dependent one requires), the compatibility flags CellB acts on, the version, and limits (a browser's storage quota). `createProjectRuntime` fills `unsupported` from the same table (`bindingSupport()`), so the two never disagree. It now also lists configured binding kinds CellB does not provide (`hyperdrive`, `vectorize`, `browser`, `send_email`, …), which were silently ignored before.

### Patch Changes

- bb0cd03: `ctx.storage.sql` refuses the pragmas workerd's SQLite authorizer refuses, with workerd's error (`not authorized: SQLITE_AUTH`; statewalker/cellb.dev#281). The following stay allowed:
  - the read-only pragmas `data_version`, `quick_check`, `table_list`, `table_info`, `table_xinfo`, `index_list`, `index_info`, `index_xinfo`, `foreign_key_list`, `foreign_key_check` and `optimize`;
  - `foreign_keys`, `defer_foreign_keys`, `case_sensitive_like`, `ignore_check_constraints`, `legacy_alter_table`, `recursive_triggers` and `reverse_unordered_selects`, which can be read or set to a boolean;
  - the same names as table-valued `pragma_*` functions.
  
  Anything else is refused: `page_count`, `auto_vacuum`, `journal_mode`, `page_size`, a write to a read-only pragma, and a non-boolean value. Code that worked on CellB but would fail on workerd now fails on both, and user SQL can no longer change how the runtime keeps the file.

## 0.17.1

### Patch Changes

- b1a481b: Dependencies: `@statewalker/webrun-rpc` ^0.17, `@statewalker/webrun-msgpack` ^0.16 and `@statewalker/webrun-http-browser` ^0.19 (their releases add API and fix stream clean-up; nothing CellB uses changed).
- 9d5c839: Fragment host on Node: each `nodejs_compat` project reads its own text vars from `process.env` (statewalker/cellb.dev#242). Its bundle's global `process` and `node:process` are the real process but for `env`, so two projects with the same var names no longer see each other's values, and a removed project's vars do not stay in the host's `process.env`. `loadProject` takes this as `processEnv: "own"`; the default (`"shared"`) is unchanged.
- 0c8fd83: Browser fragment host: the shards hold one fragment set for the origin (statewalker/cellb.dev#246). A fragment added in one tab only was served only by the shards that tab ran: requests that reached another tab's shard answered 404 or 503, and a tab that opened took over shards before its app added anything. The tabs now share their fragment sets over a BroadcastChannel. `add` returns once every open tab's shards have loaded the fragment, a newly opened tab learns the set before it starts a shard, and a fragment leaves the shards when no open tab has it enabled. A tab that reloads, navigates away or crashes is noticed through its presence lock, and when a fragment is re-added with new code or configuration, the newest copy replaces the old one in every shard.
- 319812c: workerd format: `_cf_KV` and `_cf_METADATA` are created on first use, as workerd creates them (statewalker/cellb.dev#279): `_cf_KV` with the first KV write, `_cf_METADATA` with the first alarm. Opening or only reading an object no longer writes to it (no batch uploaded, no 2 extra pages), and the name CellB records for alarms goes in with the alarm.

## 0.17.0

### Minor Changes

- 3047565: Faster Durable Objects on Node and in browsers (statewalker/cellb.dev#290):
  
  - **Node, cells kept in local files:** WAL with one sync per commit, as workerd syncs, instead of SQLite's default rollback journal (about four fsyncs a commit on the event loop). Writes now grow with concurrent clients.
    - `nodeSqliteOpener(dir, { durability: "normal" })` syncs at checkpoints only: a process crash loses nothing, a power loss may lose the last commits.
    - `cellb serve`'s fleet nodes (celld's and workerd's formats) use `"normal"`: their bucket replaces a cell's file whenever they take the cell.
  - **Node driver:** prepared statements are reused (bounded, per connection, dropped on a schema change or a rollback).
  - **Ids:** `idFromName` remembers recent names, instead of two HMACs per call.
  - **Browser:** pool databases use `locking_mode=EXCLUSIVE`. SQLite keeps its page cache across transactions instead of re-reading the file over OPFS each time, which raises reads about 16×.
  - **Warning:** CellB warns once when AsyncLocalStorage runs on Node 22's `async_hooks`, which makes Durable Object calls about 3× costlier. Run Node with `--experimental-async-context-frame` (`cellb serve` adds it), or set `CELLB_ASYNC_HOOKS_OK=1`.
- 57aed84: A browser, or any runtime without sockets, can be a live node of a workerd cluster. It calls objects that workerd instances and CellB nodes own, and serves its own objects to them, through a relay that pipes its sessions to their TCP cluster ports.
  
  The relay is built on webrun-wire:
  - one webrun-rpc port multiplexer runs over any message pipe: a WebSocket (`@statewalker/webrun-streams-ws`), a MessagePort, or another webrun-wire adapter;
  - each session is a port, carried as a webrun `Duplex`;
  - only the multiplexer's envelopes are encoded, msgpack by default, while the sessions' Cap'n Proto bytes pass through as they are; on a MessagePort both ends may ask for `codec: "structured"` and clone the envelopes instead;
  - the relay holds no key: the node makes and checks the CONNECT's MAC with WebCrypto.
  
  API:
  - On Node: `serveClusterRelay(pipe)` serves the relay over a pipe; `attachClusterBridge(server)` mounts it as a WebSocket at `/cluster`.
  - In the browser: `relayTransport(pipe)` or `webSocketRelay(url)` open it, and the bucket takes `cluster: { key, bridge }`.
  - `browserClusterNode`, `workerdDebugPort` and `relayDial` expose the transport-free parts.
  
  Fixes found by calls bouncing between workerd and CellB objects:
  - A promise that resolves to null is resolved to a capability whose calls fail. kj aborted the connection on a `none` descriptor.
  - A substream releases its callback once it has ended. A fetch that workerd answers by passing on a response from CellB, back to CellB, no longer hangs.
  - Errors cross to workerd in its tunneled form (`jsg.<Name>: <message>`). workerd showed them as internal errors before.
  - A node's record is written by one write at a time. An `advertise` racing the first lease write no longer fails.
- b0eb70d: CellB nodes join workerd clusters: `workerdPeers` and `startWorkerdClusterPort` (from `@statewalker/cellb/node`) speak workerd's cluster port (a CONNECT with the cluster key's MAC, then Cap'n Proto RPC), so live CellB and `workerd serve` nodes reach each other's Durable Objects (fetch, WebSockets, stub calls); `workerdBucket` keeps workerd's alarm index and names facet lanes as workerd does; `cellb serve --format workerd` runs a node of a workerd cluster.
- b0eb70d: `workerdBucket` keeps no copy of the cells' databases in memory (commits ship their pages, snapshots come from the runtime's images or the bucket's files), and with `localCopies` a node keeps its own SQLite copy of an object it released cleanly instead of restoring it from the bucket, when nobody wrote since (as workerd does for objects it held). Browser cells run in the persistent OPFS pool with an `idb` bucket too. `CellBackup.load` may answer `"keep"`.
- b0eb70d: A second storage format: workerd's. `format: "workerd"` (on `createCellRuntime`, `loadProject`, a browser `bucket`) gives objects workerd's ids and in-database tables, and `workerdBucket(store)` keeps them in workerd's cluster layout (snapshots and per-commit batches of SQLite pages, gzipped Cap'n Proto) on S3, OPFS, IndexedDB or memory, so CellB and `workerd serve` instances share one bucket. celld's format stays the default. See docs/workerd-format.md.

### Patch Changes

- b0eb70d: The S3 object store asks fetch for `cache: "no-store"` (except on Workers): a browser could answer a GET of a record it had just read (an object's `own.json`) from its HTTP cache, so a node in a browser saw a stale owner and refused its own commit.
- c03b8d5: `sqliteObjectStore` (celld dev's local bucket) sets its busy timeout before its first statement, so opening the bucket while `celld dev` writes to it waits for the lock instead of failing with `database is locked` (statewalker/cellb.dev#295).
- b0eb70d: Stored data reads as on workerd, and the workerd-format bucket stays sound on Node:
  
  - A backup, and a local copy reused as a session's opening snapshot, are the database file page for page, not a `VACUUM INTO` image. Before, later page frames replayed onto a rebuilt layout and corrupted the copy in the bucket.
  - A failed compaction no longer fails a commit whose batch is already in the bucket.
  - `sql.databaseSize` leaves out freelist pages, as workerd does.
  - An INTEGER beyond 2^53 reads as a rounded number, as on workerd; before, it threw a `RangeError` on Node.
  - Errors and DOMExceptions that workerd stores as host objects (enhanced error serialization) are read.

## 0.16.0

### Minor Changes

- 812aa17: "Remove with data" reaches every tab's shards (statewalker/cellb.dev#252). `joinFragmentShards`' `remove(id, { withData: true })` deleted the fragment's data only in the shards the calling tab runs. Now it leaves a marker per shard in the origin's OPFS (`.cellb-fragment-removals`) and tells the other tabs on a BroadcastChannel; they remove the fragment and its data in the shards they run. A shard that starts later (another tab, a reload) deletes the data before it serves the fragment again, at its start and before loading it. `remove` waits up to `removeWaitMs` (10 s, new option) for the other shards to clear their markers. Each marker carries the removal's epoch: a tab that added the fragment after that removal keeps its copy, and a shard clears only the marker of the removal it applied. A pending removal that fails at a shard's start is reported and kept, never stopping the shard.
- 183e1e2: Move a project's data to another host (#199). On Node:
  - `FragmentHost.exportData(id, { handOver })`, `importData(id, files, { overwrite })`, `handedOver(id)` and `reactivate(id)`;
  - `exportCellFiles`, `importCellFiles` and `reactivateCellFiles` for a `loadProject` data directory.
  
  A hand-over marks the source's data: `loadProject`, `add` and `enable` refuse it until it is reactivated or removed with its data, so only one host writes the objects. In browsers, `loadProject(url, { importCells: { files, overwrite } })` writes exported cells into the OPFS pool before any opens, so the cells round-trip browser → Node → browser.
  
  Migration and rollback: a move copies the files and does not transform them, so both hosts must run the same project version. Rolling back means reactivating the source, which kept its data, and discarding the target's copy.

### Patch Changes

- 183e1e2: "Remove with data" deletes a fragment's isolated Workers' storage too (statewalker/cellb.dev#251). Their OPFS SQLite pools in a browser shard are now named `.<pool>-ISO-<id>`: fragment ids are lowercase, so no other fragment's name can begin so, and the removal deletes them exactly, with those of the former name `.<pool>-iso-<id>` whose id holds no `-shard-`.
  
  Migration: an isolate whose pool exists under the former `-iso-` name and not under the new one goes on opening it (nothing is renamed or copied), and new isolates use the new name. Rollback: an earlier version opens the former names as before; pools created under the new name are not seen by it (their facets start empty there).

## 0.15.0

### Minor Changes

- d011b1e: "Remove with data" for the fragment hosts (statewalker-root#261): `FragmentHost.remove(id, { withData: true })` deletes `<data>/fragments/<id>/` once the fragment's project is closed, and `joinFragmentShards`' `remove(id, { withData: true })` deletes the fragment's SQLite pool (SQLite WASM's `removeVfs`) and files directory in every shard the tab runs, a disabled fragment's too (not yet isolated Workers' storage, nor the shards other tabs run). On Node, `remove` refuses an id that is not a fragment id when `withData` is set, and an `add` of an id being removed waits for its data to be gone. Added again, the fragment starts from nothing. A plain `remove` keeps the data, as before.

## 0.14.0

### Minor Changes

- ee5c4d7: The fragment host in a browser (#191): `joinFragmentShards` (`@statewalker/cellb/tabs` and `/browser`) runs one pool of shard workers shared by the origin's tabs, and `serveFragmentShard` is its worker side. Every worker holds every fragment (each in OPFS pools of its own), fragments are added and removed while it runs, and the ServiceWorker's router sends `<basePath>fragments/<id>/…` to the pool, then to the fragment DO at `idFromName(<id>)` in the shard that owns it. A project's own `cloudflare:workers` `waitUntil` now holds the scope it was loaded with, so several projects share one realm.
- 77ee968: `createFragmentHost` (`@statewalker/cellb/node`): many wrangler projects side by side in one runtime, each in a namespace of its own (`<data>/fragments/<id>/`), added and removed while it runs, each reached at `/fragments/{id}/…` through its fragment DO at `idFromName(<id>)`, with unsupported configuration reported per project (#191). A single-project host's data layout is unchanged.
- 2a6a38a: Service bindings between the projects of a fragment host (#192): `services` naming another fragment gives a working binding (`fetch` and JS RPC) whose call runs where the target's fragment DO is: in the runtime on the same shard, through the router across shards, and over HTTP (`<url>/fragments/{id}/`, `/peers/{peerId}/fragments/{id}/`) on another host by the route table (`createFragmentHost({ routes, remote, peerId })`, `joinFragmentShards({ routes, peers })`, `FragmentHost.serveLink`). Only structured-cloneable values and one stream per call cross, in every placement, and a function, stub or `Request` fails with a `DataCloneError` naming the call; a call while the target or the caller is not active fails at once with `ServiceUnavailableError`. `ProjectHost.services` / `LoadProjectOptions.services` take a `ServiceResolver` for other hosts.
- a94c59d: Fragment states and the host's own peer path (statewalker-root#259): `FragmentHost.disable`/`enable`/`state` on Node and `joinFragmentShards`' `disable`/`enable`/`state` in browsers keep a fragment known while it is stopped. A disabled fragment answers 503 and an unknown one 404 without waking a DO; in a browser the ServiceWorker's router answers both itself, from the fragment table the tabs tell it. `/peers/{peerId}/fragments/{id}/…` with the host's own `peerId` (`createFragmentHost({ peerId })`, `joinFragmentShards({ peerId })`) answers as `/fragments/{id}/…`.

### Patch Changes

- 9c798a0: The fragment host's default entry is the project's one declared Durable Object binding even when it also has D1, KV, queues or workflows (the runtime's hidden bindings are never an entry), and conformance runs celld's examples side by side in one fragment host (#191).

## 0.13.1

### Patch Changes

- 52e0b35: Under ownership (a fleet), a cell's container lives with the node's lease on the cell (#225). A node that loses the cell while it keeps running (its lease fenced after a pause or a partition) destroys the cell's container at once, and one that gives the cell back destroys it before the release; before, the container stayed until its inactivity timeout (10 minutes by default) while the new owner ran one of its own. A cell that stays on its node keeps its container across its object's instances, as before.
- 3d555af: A cellb follower in celld's log tier answers an append without waiting for the files the bucket already holds to be deleted (#228). Nearly every append carries celld's truncation watermark; the follower listed its directory and deleted the segments below it before replying, and those deletes also took the threads of Node's pool that the next write needed. Under load the appends ran slow enough for celld to evict the follower ("gray follower") or to count an append as failed, and its acknowledgements fell back to the bucket. The deletes now run after the replies, one prune at a time per leader; the base they prune to is on disk first.
  
  Its durable writes (a segment, `state.json`) now run as one synchronous step on a worker thread of their own, as celld's follower writes on a blocking thread: through `fs/promises` each of open, write, fsync, close and the directory's fsync was a trip through Node's 4-thread pool, which the node's other file work fills under load.
- 52e0b35: A fleet node that leaves (SIGTERM, `FleetNode.close()`) answers the requests a client already sent on a kept-alive connection (#222). It dropped its idle connections at once, so a request on its way, sent by a client or load balancer that had not yet seen the node go, was reset (`ECONNRESET`). The node now stops accepting connections, keeps the open ones for 500 ms (within the drain period), and answers each request meanwhile with `Connection: close`.
- 3d555af: A leaving node's peer server answers the calls other nodes already sent on its pooled tunnels. It dropped its idle tunnels at once, so a call routed to it at that moment failed with "socket hang up" (a 500 at the node that routed it). It now stops accepting tunnels, keeps the open ones for 500 ms and answers with `Connection: close`; its cells are released by then, so such a call is told to re-resolve the owner and lands on the next one.

## 0.13.0

### Minor Changes

- 923683f: Fleet nodes run containers. `startFleetNode({ containers })` and `cellb serve --containers MODULE` (`CELLB_CONTAINERS`) give the node a container engine for the project's `containers` classes; the module's default export is the engine or a function that makes one (`loadContainerEngine` from `@statewalker/cellb/node`). A cell's container runs on the node that owns the cell: when the cell moves (its node dies or leaves), the next owner starts the same image (`cellb.containers.<class>`) and runs the same scripts, and the cell's storage goes on. Before, a fleet node reported every `containers` class as unsupported.

### Patch Changes

- bcad763: A cellb follower in celld's log tier keeps its place under load. celld evicts a follower whose appends stay slower than max(4 × its siblings', 25 ms) for 2 s ("gray follower evicted"), and its acknowledgements then fall back to the bucket. cellb's follower fsynced two files per append, a segment and `state.json`, one append at a time, so on a slow disk celld dropped it. As celld's follower does, the appends that arrive while a leader's last write is on its way to disk are now written together, as one segment file headed by the fragment's range: one file and one directory fsync per burst. `state.json` changes only with the epoch, a seal or a truncation without entries. Segments written by 0.12.0 still load.
- 923683f: A cell of a crashed node answers again once the node's lease has run out (about 10 s). The node taking the cell recovers the dead node's log tier session first, as celld does at the takeover (`ensure_recovered`); before, it waited for a recoverer's sweep, every 30 s, so the cells came back 10 to 40 s after the crash. `celldBucket(…, { recoverDead })` is the hook; `startFleetNode` wires it to its recoverer.

## 0.12.0

### Minor Changes

- bba1530: `ctx.container`: objects of a `containers` class get Cloudflare's container API when the host gives the runtime a container engine (`loadProject(…, { containers })`, `ProjectHost.containers`, `createCellRuntime({ containers })`) and the class has an image under the new `cellb.containers` key of its wrangler config (file references are read when loading and by `cellb build`). One container per cell, kept across the object's instances, destroyed after its inactivity timeout or by `close()`. The engine port and `createContainer` are exported from `@statewalker/cellb/container`. Without an engine or an image, the class is still reported in `unsupported`, now saying which is missing. `enableInternet` is passed to the engine, which decides whether a container may have egress. An image may set `workdir` (the working directory of its entrypoint and `exec()`), and `getTcpPort().fetch()` passes a `Request` through unchanged, so a WebSocket upgrade request (its headers as an own property, as `@statewalker/webrun-http-browser` builds it) reaches the engine intact. A container counts calls still running as activity; a `destroy()` during `start()` destroys what the start brings up; a closing runtime starts none and destroys them after its grace period. File references must stay inside the project and name UTF-8 text files.
- dd97c20: Mixed celld + cellb fleets on one bucket (#208): requests for a cell another node owns now reach that node however they arrive. Events queued on a node whose claim of the cell failed are sent to the owner instead of failing with `ObjectClosedError`; a newer host for the cell is no longer closed by an older request's reroute; when the owner's lease runs out between the failed claim and the owner lookup, the cell is claimed locally, as celld does. An owner that cannot be reached (its process died while its node lease is live) is reported as celld reports it: `DurableObjectRoutingError: The Durable Object owner is currently unreachable` (exported), instead of the socket's error. `celldBucket(...).advertise()` re-arms the lease deadline, so a node whose renewals stop after an advertise still fences its cells (#178). A peer server (and `celldPeers`) on a bucket without the fleet's peer secret creates `fleet/peer-auth.json`, as celld's first node does, instead of refusing to start: a fleet of cellb nodes only, or one a cellb node joins first, routes between its nodes.
  
  `cellb serve [project] --bucket s3://NAME[/PREFIX] [--endpoint URL] [--listen IP:PORT] [--internal-listen IP:PORT] [--advertise ADDR:PORT] [--node NAME]` runs a project as a node of a celld fleet, with celld's flags and environment (`CELLD_BUCKET`, `S3_ENDPOINT`, `AWS_*`): the cells in the bucket under celld's ownership records, celld's peer tunnel on the internal listener, the Worker (WebSockets included) on the public one. SIGTERM releases the node's cells. The same node is `startFleetNode()` from `@statewalker/cellb/node`.
  
  **Data loss fixed: celld's takeover recovery gate.** In celld's default `CELLD_DURABILITY=fleet`, a celld node acknowledges writes its followers hold before they reach the cell's prefix in the bucket. cellb took a cell from a dead celld node as soon as its lease expired and restored a stale generation, losing acknowledged writes. `celldBucket` now takes such a cell only once that node's log is recovered (`log.state` in `nodes/<node>.json` is `sealed`, or there is no `log`), as celld does; until then requests answer `DurableObjectRoutingError`, and a running celld node recovers the log.
  
  A leaving node (SIGTERM, `FleetNode.close()`) drains its requests in flight, releases its cells while its peer server still answers (a request routed to it meanwhile is told to re-resolve), then stops; open peer tunnels no longer keep `startCelldPeerServer(...).close()` from finishing. A request whose owner left between the lookup and the call claims the cell where it is.
  
  `cellb serve` runs AsyncLocalStorage on AsyncContextFrame: on Node 22 it relaunches itself with `--experimental-async-context-frame` (the default from Node 24) unless `execArgv` or `NODE_OPTIONS` names that flag either way, and its ready line says which (`AsyncLocalStorage: frame`). On async_hooks every promise paid for it, and a node served 2.7 times fewer requests. The relaunched process exits when its parent dies, SIGKILL included. Fleet nodes log pages with `pageCapture`. `s3ObjectStore` derives the SigV4 signing key once per day, region and secret instead of per request, and hashes with `@noble/hashes` instead of WebCrypto's digest.
  
  Routing between nodes is cheaper: `celldPeers` reuses idle peer tunnels (h1 keep-alive inside, as celld does) and the peer server keeps tunnels open for the next call, from celld or cellb; a node remembers where it last reached a cell and calls that owner directly (a non-owner used to open and delete a local database for every routed call), forgetting the route when the owner answers stale-owner, has closed the cell, or cannot be reached.
  
  
  **cellb as a follower in celld's log tier.** celld recruits followers among every live node, a cellb node included; cellb answered 404, celld quarantined it and fell back to bucket acknowledgements. `cellb serve` now serves `/peer/log/append`, `/seal` and `/tail` (`createLogFollower`, `startCelldPeerServer({ follower })`): it holds the leaders' LTX segments on disk (`--data`), so celld acknowledges on it, and hands them to the node that recovers a dead leader. A node with a peer server reports memory headroom in its node record, which celld's first-readiness gate requires: a celld node started while a cellb node was live never became ready.
  
  A call is sent to another node only when it never started: `ObjectClosedError` carries `notStarted`, and only such a closure answers stale-owner (a call its node closed while it ran may have written). Calls forwarded to a node are served there or answered stale-owner, never forwarded again (`CellRuntime.localNamespace(binding)`), and a node that holds a cell open serves it whatever route it remembered. `cellb serve` keeps its signal handlers while it leaves the fleet, so a signal that reaches it twice (process group and relaunching parent) no longer kills it half way.
- b457835: cellb leads and recovers sessions of celld's log tier, as a celld node does (#209). `cellb serve` (`startFleetNode`) leads unless `--durability bucket` (`CELLD_DURABILITY`): its commits are acknowledged once its followers (celld or cellb nodes) hold their LTX segments, or once the bucket does, whichever is first, with uploads kept in TXID order. Every node recovers the session of a dead leader, celld's or cellb's (claim, seal and tail the followers, upload what the bucket lacks, seal), unless it left celld node bundles. The node record is written by compare-and-swap and carries the session (`log`); a node that published one keeps its record, expired and sealed, when it closes. New exports from `@statewalker/cellb/node`: `createLogLeader`, `createLogRecoverer`, `createLogFollower`; `celldBucket(...).setShipper()`, `.setLog()`, `.session()`, `.flush()`.
  
  A route to a cell's owner stays while calls keep reaching the owner through it (`routeTtlMs`, default 60 s since the last use): a node no longer opens and deletes a local database for every remote cell once a minute (#210). A log tier leader sends everything queued for a follower in one append.
- 9596497: `@statewalker/cellb/node` exports `startProjectShards({ shards, dir, data?, files? })`: one wrangler project over several worker threads, as `/browser`'s `startProjectShards` runs one over workers (#186). Each thread runs `loadNodeProject` and owns the cells `shardOf(id, shards)` gives it; a port links every two threads, so a Durable Object call from any thread runs in the owner's, and ingress goes round robin. Thread `i` keeps its files in `<data>/s<i>` (memory without `data`). With `files`, the cells' LTX log goes to that FilesApi, served from the main thread, and each run restores the cells from it into temporary files, so a later run with another number of threads opens them where the last one left them. Without `files`, the cells live in `data`, which keeps the thread count it was made with and refuses another.
- cd03016: `startProjectShards({ bucket })` also takes a function, `(shard) => BrowserBucket`, so that each shard can get its own bucket (#185). This lets shards keep their cells on the page's own FilesApi (a folder, S3, memory): `{ ltx, node, files: { port: filesApiPort(files).port } }` per shard. The MessagePorts in a shard's bucket (`files: { port }`, `ltxStore.port`) are transferred with that shard's init. Before, a function was spread as if it were an object, and the shards silently ran on their own OPFS pools.
  
  More than one shard on one `ltx` storage now works. Each runtime's own databases (`__cellb/alarms`, `__cellb/cron`) are kept as `__cellb/s<shard>/…`, through the new `ownDatabasesScope` option of `browserProjectRuntime`, which `startProjectShards` and `joinProjectShards` set. Before, the second shard waited 20 s on the first one's lock on `__cellb/alarms` and failed. A single runtime keeps the plain names.

### Patch Changes

- b457835: A fleet node's lease deadline timer that fires before the lease's clock reaches the deadline (timers round) is armed again for the rest, instead of leaving the node without a deadline while its renewals are stuck: such a node kept its cells past its lease's validity (statewalker/cellb.dev#212).
- 8bc1ff6: `dispose()` of a loaded Worker ends its isolate (#206), as in workerd: the worker thread on Node, or the Dedicated Worker in a browser, is terminated at once, so a Worker that never yields stops too, and its calls in flight reject with `loaded Worker "<id>" was disposed`. Before, `dispose()` only dropped the id from the cache: every `env.LOADER.load()` left its thread running until the runtime closed, and a runaway Worker could not be stopped. A disposed `load()` handle now refuses later calls; after a `get(id)` handle is disposed, the next `get(id)` loads the code again, as before.
- 6af4ca0: A browser worker's memory no longer grows with the data its cells write (#184). The SQLite WASM page hook kept a copy of every page a cell wrote until a log took them, but storage that takes no pages never did: an OPFS pool without a bucket, a backup, or a changeset log. A commit now drops those pages, and the runtime's own `__cellb/` databases get no page hook. In Chromium, one page whose 4 workers wrote 6 GiB stays at about 1.7 GB of renderer memory, against 8.3 GB before. `WasmSqliteDriver` takes a fifth argument, `{ pageHook: false }`, for a database whose pages no log takes.
- 875fde1: Faster writes in browsers when a cell's storage takes no pages, such as an OPFS pool without a bucket (#194). The SQLite WASM page hook copied every write, and the commit then dropped the copy. The object host now tells the driver whether its storage takes pages, through a new optional `recordPages(on)` on `SyncSqlDriver`, and the hook records nothing when it does not. With 4 workers, writes went from about 181 to about 225 MB/s. A log or bucket still takes every page as before.
- 6c6a13e: Browser loader: a literal `import("./x.js")` of a module the loaded Worker does not have fails when it runs ("No such module"), as on workerd and on Node, instead of failing the whole load. Kitesurf's page runtime imports its classic-script module this way and has it only for pages with `<script>` tags, so pages without scripts could not be opened in a browser.

## 0.11.1

### Patch Changes

- aab4dda: A node whose cells were fenced (a lease renewal that failed or landed after the local deadline) takes its cells again on their next event, at the next epoch. The fenced object's lease release no longer races the new object's claim on `own.json`, which refused the cell as "owned by another node" and left it released for celld to take. Every lapse fences the cells holding the current fence, so a cell taken again is fenced by the next lapse; a node claims no cell while its lease has lapsed; and the node keeps renewing after a failed renewal instead of stopping for good.

## 0.11.0

### Minor Changes

- bf5a11b: Moves to webrun-wire's current lines (statewalker/statewalker-root#69): `@statewalker/webrun-rpc`
  ^0.11.0 -> ^0.15.0, `@statewalker/webrun-streams` ^0.3.0 -> ^0.6.0,
  `@statewalker/webrun-http-streams` ^0.5.0 -> ^0.8.0 and `@statewalker/webrun-http-browser`
  ^0.13.0 -> ^0.17.0; the optional peer `@statewalker/webrun-site-host` ^0.4.0 -> ^0.6.0. These are
  breaking lines: webrun-rpc's port wire changed across them, so a page hosting sites with cellb
  must serve the ServiceWorker script (`/sw-worker.js`) from `@statewalker/webrun-http-browser`
  0.17 too. No API change in cellb. An error a loaded Worker's `fetch` throws in its isolate still
  reaches the caller with the stack where it was thrown (webrun-http-streams 0.6 leaves it out of
  its error header unless asked); an error of the host's `globalOutbound` Fetcher now reaches the
  loaded code without the host's stack.

## 0.10.0

### Minor Changes

- cf34cc4: **Move to `@statewalker/webrun-files` 0.12, with the webrun-sites releases built on it.** The dependency ranges move:
  - webrun-files, -browser, -mem and -node go to ^0.12.0;
  - the optional peers move to webrun-bundler ^0.2.0, webrun-modules ^0.4.0, webrun-site-builder ^0.3.0 and webrun-site-host ^0.4.0.
  
  These are breaking lines. webrun-files 0.12 resolves `..` segments before any filter, guard or mount sees a path, and throws `Path climbs above the root` above the root. Consumers must use the same lines, so a single copy of the webrun-files core is installed. webrun-site-builder 0.3 uses the global `URLPattern` (Node 24 or newer, or a browser).

## 0.9.2

### Patch Changes

- d3aa0a5: `installProjectRouter(self)` typechecks with TypeScript's WebWorker lib: `ServiceWorkerScope.addEventListener` takes a listener of `Event` instead of `never`, which a real `ServiceWorkerGlobalScope` was not assignable to.

## 0.9.1

### Patch Changes

- ea06919: Follow-ups to the Worker Loader changes of 0.8.9:
  
  - In a browser isolate, an `import()` in code the loaded Worker builds with `Function` (or `AsyncFunction` and the generator constructors) resolves against its modules, as on Node and workerd: the isolate's function constructors route it. Kitesurf imports page modules this way; before, such an `import()` resolved against the isolate worker's URL.
  - A `Response.error()` returned across an isolate arrives as an error response (status 0) instead of failing the call; a response with a status the `Response` constructor refuses arrives without a body, still reporting its status.
  - Loading code finds a module's import() calls and its export names in one parse instead of two (a CommonJS module still has its own scan).

## 0.9.0

### Minor Changes

- 7f21ad8: A project loaded in a browser has `exportCells()`: the cells' databases from its OPFS pool, as `[file name, bytes]`. The names are the ones `nodeSqliteOpener(dir)` gives the same cells, so a data directory on Node (`loadProject(dir, { data })`) starts where the browser's cells are. A project whose cells are not in a pool (a bucket) returns none.

### Patch Changes

- 3fa2705: node:sqlite on Node 22: a zero-length BLOB is stored as a BLOB, not as NULL. Node 22 binds a view whose buffer has no backing store (`new ArrayBuffer(0)`, or a `Uint8Array` made from one) as NULL, so `sql.exec("INSERT … VALUES (?)", new ArrayBuffer(0))` stored NULL where workerd stores an empty BLOB, and the sqlite object store (celld dev's bucket) refused an empty object (`NOT NULL constraint failed: objects.body`). Zero-length bytes are now bound as an empty view over a real buffer. SQLite WASM was not affected.
- e4354f8: Alarms and cron triggers more than about 24.8 days ahead now fire once, when they are due. setTimeout takes at most 2^31 − 1 ms and fires any longer delay after 1 ms. Before this fix:
  
  - An alarm set further ahead fired at once, found itself not yet due, re-armed, and woke its object every millisecond. celld's workflows set 30-day alarms.
  - A cron trigger whose occurrences are further apart than that ran its `scheduled()` handler at once, then ran each following occurrence about every millisecond, each with a future `scheduledTime`. This covers any monthly or yearly trigger.
  
  Both now wait in steps of at most 2^31 − 1 ms.

## 0.8.9

### Patch Changes

- 6bdec16: cellb now depends on webrun-rpc 0.11, webrun-streams 0.3, webrun-http-streams 0.5 and webrun-http-browser 0.13. cellb's API and its messages on the wire are unchanged.
  
  - **HTTP over a port, through webrun-http-streams:** a response body that is idle when its exchange is torn down is cancelled at once, with the abort's reason. Examples are an SSE stream between events or a long poll. Before, it was cancelled only when its next chunk arrived. A handler waiting on its request body fails at once, and an upload is cancelled as soon as its request's signal aborts.
  - **Windowed HTTP links:** from a link's second exchange on, a request's body goes out before the peer's ack instead of waiting a round trip for it (webrun-rpc's `presumeAck`). The isolate links have no window and are unaffected.
  - **Ports closed before a stream starts:** a stream on such a port now fails at once instead of waiting.
- a5ce11c: Worker Loader and Workers behaviours of workerd that CellB lacked (found running Cloudflare's Kitesurf browser engine Worker on CellB):
  
  - A class as the default export (`export default class extends WorkerEntrypoint`) answers `fetch`, `scheduled` and `queue` with an instance per event, built with `(ctx, env)`; the static assets router passes it the requests the assets do not answer. Before, such a Worker answered "Worker has no fetch handler", and with assets every miss was a 404.
  - A wasm import (`CompiledWasm` rule) is compiled synchronously, as workerd imports one. Its top-level `await WebAssembly.compile` made every importer async, and with circular imports and a dynamic `import()` esbuild's async module inits waited on each other: `loadProject` never settled.
  - Worker Loader `{ cjs }` modules: not in strict mode unless they say so, `this` is `module.exports`, and an import gives `module.exports` as the default export. Before, the module was `undefined`.
  - `abortIsolate(reason)` of `cloudflare:workers`: in a loaded Worker's isolate, the call and the calls in flight reject with `internal error; reference = …`, the isolate ends, and the next `get()` of its id loads the code again (workerd's `abortIsolateDynamic` test). Before, code importing it did not build.
  - `stub.dup()` on stubs that cross into an isolate gives another stub of the same value, released on its own; on Durable Object stubs, service and loaded-Worker entrypoint stubs in one realm, it gives the stub. Before, `dup` was sent as a remote method call. (A function or `RpcTarget` passed within one realm is still the value itself, with no `dup`.)
  - `Request`, `Response`, `Headers` and `ReadableStream` values cross an isolate in arguments and results, as on workerd; bodies stream over a port of their own when read, and a body cancelled unread is cancelled on the sending side. Before, they failed with `DataCloneError`. In one realm, a call passes a Request, Response or stream itself and copies Headers.
  - A loaded Worker's isolate lets its code assign `navigator` (Node's and a Dedicated Worker's are getters).
  - `Uint8Array.prototype.toBase64`/`toHex` and `Uint8Array.fromBase64`/`fromHex` where the engine lacks them (Node 22).
  - workerd's read-only `/bundle` in `node:fs` (nodejs_compat), on Node and in browser bundles: each `.wasm`, Text or Data module a bundle imports, named `<sha1>-<file name>` as wrangler uploads it (`readdirSync`, `readFileSync`, `statSync`, `existsSync`, `accessSync`, their callback forms and `promises`). On Node every other path is still the real file system.
  - Worker code's `Request` takes a streamed body without `duplex: "half"`, as workerd does (Node's `Request` refuses one without it); the outbound `fetch()` of a loaded Worker builds its requests with it.
  - `import()` in a loaded Worker resolves against its own modules, as on workerd: a module's whole name (a URL, say) or a path relative to the importer, also when computed at run time (Node and the browser loader). On Node, an `import()` in code built with `Function` resolves too, through module hooks in the isolate thread (`module.registerHooks`, Node 22.15 and later). Before, such specifiers went to the host's own loader and failed.
  - `withUpgrade` is exported from `@statewalker/cellb`: in a browser `new Request()` drops `Upgrade` and `Sec-WebSocket-*`, so an embedder that hands a project a WebSocket from a page (a project in a Dedicated Worker) had no public way to make the upgrade request.
  - A browser isolate keeps its channel to the host when the loaded code replaces the global `postMessage` (a page emulation such as Kitesurf's window does): the isolate worker takes its own `postMessage` and listeners before the code runs. Before, every later answer went into the code's own `postMessage` and the host waited forever.
  - An import in loaded code that names none of its modules (a missing sibling, a package) no longer fails the whole load: it becomes a module that throws when it is evaluated, as on workerd, so an unused module may import anything, and a CommonJS `require()` of something absent throws where it is called (`try { require("optional") } catch {}` works). A static import of a module's whole name (a URL) resolves to it.

## 0.8.8

### Patch Changes

- 2292f58: node:sqlite driver: `restore()` loads the extensions loaded before (e.g. a cell's `sqlExtensions` such as `sqlite_vec`) into the new connection. A cell restored from a backup lost them: its first `vec_version()` failed with "no such function". SQL still cannot load a library by itself after a restore.
  
  An in-memory driver's `restore()` makes a directory for the database file; `close()` (or process exit) now removes it, where it was left in the temp directory. A connection whose extensions fail to load is closed before the error is thrown.

## 0.8.7

### Patch Changes

- Release of the changes since the last published version:
  
  - exports changed

## 0.8.6

### Patch Changes

- 3a64eff: While an async `ctx.storage.transaction()` is open, async storage writes from another event (`put`, `delete`, `deleteAll`, `setAlarm`, `deleteAlarm`) wait until it ends, as that event would on workerd. Before, they ran inside the transaction's savepoint, and its rollback undid them. Reads don't wait, so a transaction can still await a read another event started. A synchronous write from another event (`sql.exec`, `kv.put`) cannot wait; CellB warns about it once per object. Events are told apart through async context (Node, or engines with `AsyncContext`); elsewhere nothing changes.

## 0.8.5

### Patch Changes

- b97e764: On a celld bucket, commits are logged from the WAL also for cells without a data directory. `nodeSqliteOpener(undefined, { pageCapture: true })` keeps each cell in a temporary file (not synced, removed when the cell closes or the process exits), so its commits' pages are read from the WAL instead of imaging and diffing the whole database per commit. `loadProject` on Node turns page capture on when its storage logs pages, and Node isolates' facets use it too. The runtime's own databases are never page-captured, and a captured database whose pages nobody reads keeps its WAL bounded.
- 487d52c: An object's async `ctx.storage.transaction()` calls now run one after another, as on workerd. Before, two calls that had both passed the input gate could overlap. Each opened the same savepoint, so when one rolled back it also undid the other's writes.
  
  D1 hit this. Miniflare's D1 object reads each request's body before it starts the request's transaction, so concurrent queries overlapped. EmDash 1.5's first start then failed with `no such table: _emdash_migrations_lock`: a failing read rolled back the `CREATE TABLE` that a concurrent migration had just run.
  
  A `transaction()` awaited inside another transaction's closure nests, as on workerd, wherever async context is available (Node, and engines with `AsyncContext`). Elsewhere, in most browsers today, such a call waits forever: use the closure's `txn` argument there.

## 0.8.4

### Patch Changes

- a4d8821: Only `nodejs_compat` and `nodejs_compat_v2` turn on Node.js compatibility, as in workerd and Wrangler. Before, any flag starting with `nodejs_compat` did, so a project with only `nodejs_compat_populate_process_env` got the Node.js modules and a filled `process.env` that workerd would not give it.

## 0.8.3

### Patch Changes

- 44a9e41: A project with `nodejs_compat_populate_process_env` or `nodejs_compat_do_not_populate_process_env` is no longer told these flags are unsupported: every host already honours them when it fills `process.env`.
- 52392b2: A browser runtime's OPFS pool (`sahpoolOpener`, used by `browserProjectRuntime`) grows ahead of its cells instead of once it is full. Each new slot is an OPFS file with a sync access handle, made one at a time, and in a busy worker each one takes seconds, about 5 s with 32 Flue conversations in one worker. Before, the pool counted only the files that already existed, so it did not see the journals open cells were about to create. Its background growth ran from a microtask that ran late under load. And a cell that found the pool full waited for it to double (64 more handles, minutes), which looked like a hang: 32 conversations in one worker stalled. Now an open cell counts its journal until it has one; every open (a failed one too) starts the background growth, which keeps two thirds of the pool free; a growth step asks for its 16 slots in parallel (about one slot's wait instead of sixteen); and a cell waiting for room waits for what was needed when it asked, not for later reservations.

## 0.8.2

### Patch Changes

- 4ad45bc: `hostSitesForWorker` and `siteCompiler`'s default host work on pages served over https. A request reaches the page's handler through webrun-http-browser, which before 0.12.5 rebuilt its url as `http://<host>/…`. The site's handler is registered under the page's own URL (`https://<host>/…/`), so on an https page no request reached it: every one answered "404 Error 404: Not found" (over http nothing showed). cellb is now on `@statewalker/webrun-http-browser` ^0.12.5, which rebuilds the url at the page's scheme, and `HostedSiteBuilder`'s page side (`SwHttpAdapter`) now comes from cellb's own webrun-http-browser. Before, it came from the ^0.7 copy that webrun-site-host depends on. cellb's copy is the version whose ServiceWorker hosts serve, and the one with the fix.

## 0.8.1

### Patch Changes

- c7d25a8: The browser Worker Loader rewrote a loaded module's imports (`cloudflare:workers` → its shim, relative paths → sibling Blob URLs) with a regex over the whole text, so the same words inside a string, a template, a comment or a regular expression were rewritten too: a code generator whose template contains `from "cloudflare:workers"` emitted a `blob:` URL. The module is now scanned as code, and only its own `import … from`, `import "…"`, `export … from` and `import(…)` specifiers are rewritten.
- bb9d50d: `lowerAwait` (the fallback that lowers async functions for a browser build with a top-level await, such as a `.wasm` import) passed `arguments` to a lowered async arrow whenever the word appeared in its body, in a string, a comment or a nested function's own `arguments`. In a class field or a static block that is a SyntaxError (`'arguments' is not allowed in class field initializer`), so such a bundle failed to load. An arrow now gets its enclosing function's `arguments` only when it reads them itself.

## 0.8.0

### Minor Changes

- 72fffc5: Smaller browser bundles. A page that joins a project shared by the tabs and its ServiceWorker
  import `joinProjectShards` and `installProjectRouter` from the new `@statewalker/cellb/tabs`
  entry, which holds only the routing code (about 75 KB minified instead of about 280 KB). In a
  shard, the binding implementations a project declares load on demand: `loadProjectBindings(config)`
  imports Miniflare's D1 simulator, celld's KV, queue and workflow code, R2, assets, cron and Worker
  Loaders only for the bindings `wrangler.json` names, and the HTMLRewriter glue loads on first use.
  The counter demo's shard worker goes from 759 KB to 488 KB, 214 KB of which is SQLite's own JS.
  
  `createProjectRuntime(config, module, host)` now takes these implementations in
  `host.bindings` (`bindings: await loadProjectBindings(config)`); a config that declares a binding
  the host did not load is refused with an error saying so. `loadProject`, `browserProjectRuntime`
  and the Node hosts load them themselves.
- 0da6edf: Non-JS imports follow wrangler's module rules: `import mod from "./add.wasm"` (and `./add.wasm?module`) gives a compiled `WebAssembly.Module`, as workerd's `CompiledWasm` rule; `.bin` an `ArrayBuffer` (`Data`); `.txt`, `.html`, `.sql` a string (`Text`). A project's own `rules` (`CompiledWasm`, `Data`, `Text`, with `globs` and `fallthrough`) are honoured. `loadProject` on Node and `cellb build` inline the bytes, so a built `worker.js` stays self-contained for browsers.
  
  A project that already had a rule such as `{ type: "Data", globs: ["**/*.txt"] }` now gets an `ArrayBuffer` for those imports, as on wrangler.

## 0.7.0

### Minor Changes

- b490cdc: `loadProject` in browsers loads a project from its sources, with a `compile` option (#72):
  `bundleCompiler` (new entry `@statewalker/cellb/bundle`: webrun-bundler on esbuild-wasm, one ES
  module) or `siteCompiler` (`@statewalker/cellb/site`: modules compiled one by one and served from a
  ServiceWorker; `siteHostOverPort` / `hostSitesForWorker` let a page host a worker's site). Without
  `compile`, only `cellb build` folders load, as before. `@statewalker/webrun-bundler` is a new
  optional peer dependency. Importing the `node:*` polyfills (`@statewalker/cellb/host-modules`) no
  longer fails in a realm without `process`.

### Patch Changes

- b7a0fd4: A request no longer gets copied so that its signal also aborts when the runtime closes. Since 0.2.0 every request to `runtime.fetch` and to a Durable Object's `fetch` was copied with a merged signal (`new Request(req, { signal: AbortSignal.any([...]) })`), about 7 µs each, which halved in-process throughput (about 80,000 → 40,000 requests a second on Node). The request is now handed over as it is, and its `signal` is a getter that merges the two signals the first time it is read: a long poll or an SSE stream that waits on it still ends when the runtime closes, and a handler that never reads it pays nothing. One difference: a copy the handler makes itself (`new Request(req)`, or `fetch(req)` to forward it) takes the request's own signal, without the runtime's.

## 0.6.0

### Minor Changes

- bf63830: Cells on LTX files (`bucket: { ltx }`) can live on any FilesApi the app opens before it starts its shard workers: a folder on the user's disk (File System Access), memory, OPFS, a key/value store, S3. `files` takes `{ port }` (a FilesApi served with `filesApiPort` / `serveFilesApi`, called over `@statewalker/webrun-rpc` from the store worker) or `{ module, args }` (built in the store worker), besides the `"opfs-sync" | "opfs" | "memory"` presets; `ltxStore: { sab, port }` uses a store the app runs itself (`serveLtxStore`, on the page) instead of a store worker. `serveLtxStore` takes a `room` option for the free-space check and its `close()` ends the store's work and releases its Web Locks; a store worker that fails to open its FilesApi now fails the shard's start with the reason (and is terminated).
  
  A compaction now moves its new snapshot into place before it removes the files it replaces. It removed them first, so a compaction cut short between the two steps (a closed tab) left only the `.tmp` snapshot, which the next open deleted, and the cell with it. A cell whose compaction stopped after the move opens from the snapshot, and the files it covers are removed.
  
  Fixes in the LTX store for bugs present in earlier releases:

  - After a compaction's swap, the store reopened the cell outside its request queue, so a commit made meanwhile could be dropped from the reopened view, and the next commit then wrote over its file (that transaction lost). The reopen now happens in the queue.
  - The VFS took any answer in the shared buffer for its current request: the late answer to a request it had given up on (after 30 s) was read as the next request's (wrong pages). Requests are now numbered and answers tagged.
  - A commit the VFS gave up on (SQLite rolled it back) was still written and kept by the store. It is now dropped, whether a newer request has come or the commit finished too close to the VFS's deadline.
  - A snapshot file that does not open (a move done as a copy, cut short) is skipped, so the cell is read from the files it was made from.

## 0.5.2

### Patch Changes

- 633abd6: Loading `@statewalker/cellb/node` (`loadProject`, `nodeSqliteOpener`, `sqliteObjectStore`) no longer prints Node's "SQLite is an experimental feature" warning. cellb picks `node:sqlite`, not its user, so the warning only added noise on every start. Only that one warning is held back while the module loads; every other warning still prints.
- c08efbd: Depends on `@statewalker/webrun-http-browser` 0.12.2, which counts a WebSocket message's UTF-8 size natively instead of in a JavaScript loop. Both ends of every socket count each message, and the loop held 64 KiB echoes into a loaded Worker at about 75 MB/s on Node. With 0.12.2 (bench/README.md): 64 KiB messages 227 MB/s on Node and 132 MB/s in Chromium, 1 KiB messages 32,665 and 15,917 per second, echo p50 0.09 ms and 0.1 ms.

## 0.5.1

### Patch Changes

- Release of the changes since the last published version:
  
  - exports changed

## 0.5.0

### Minor Changes

- 0ce1778: `loadProject(source, options)` in both `@statewalker/cellb/node` and `@statewalker/cellb/browser` (#67): the same name and options (`data`, `bucket`, `ai`, and in browsers `sqlite3` and `isolateScript`), returning `{ config, runtime, unsupported, fetch, close }`. Node loads a wrangler folder (bundled with esbuild, as `loadNodeProject`), a built folder, or a FilesApi holding either; a browser loads a built folder by URL or from a FilesApi, starting SQLite WASM, the OPFS pool (`<data>`), the files directory (`<data>-files`) and the package's own isolate worker itself. The new `cellb build <dir> --out <folder>` command (and `buildProject`) writes that folder: `wrangler.json`, `worker.js` (bundled for browsers), `assets/` and a `cellb.json` manifest. `browserProjectRuntime`'s `isolateScript` also takes a function that starts the Dedicated Worker. `loadNodeProject` and `browserProjectRuntime` stay as the lower-level calls.

### Patch Changes

- 1d11898: When a runtime closes, every socket into a loaded Worker's isolate hears 1001 at once, including those whose server end the Worker never accepted. Before, such a socket's client learned only through the heartbeat (1006, after about 20 s). A 101 from an isolate now carries the frames its server sent before the response was handed over (partyserver greets in `onConnect`), and the host's end replays them, so the socket's own port goes to the client and no relay stays in the isolate for the socket's life.

## 0.4.0

### Minor Changes

- bfa1873: The router of a project shared by tabs (`installProjectRouter` / `joinProjectShards` / `serveProjectShard`) now runs on webrun-http-browser's ServiceWorker dispatcher. The ServiceWorker no longer keeps a `CellRouter` per project. A tab attaches its shard workers with the package's adapter; a shard serves with `serveHttpInWorker` and reaches the other shards through `http://cellb.internal/<project>/`. Re-linking after a ServiceWorker restart, owner liveness, wake, keep-alive and drain on hand-over are the package's.
  
  What cellb adds is unchanged:
  
  - the project urls: `basePath`, a root project with `passthrough` and the host page, and `stripBase`;
  - the page's cookies in and the Worker's `Set-Cookie` out;
  - no `x-cellb*` control headers from pages, on fetches or sockets;
  - calls between shards routed to the shard that owns the object, failing with `ShardOwnerLostError` when its owner is lost.
  
  `installProjectRouter` returns `{ dispatcher }` instead of `{ routers }`. Nothing read `routers`.
  
  A request to a project that no tab has ever served now goes to the network, as the page sent it. Before, it waited for a shard for up to 15 s, then answered 503. A root project's host page still covers navigations no tab serves. A project whose tabs have all closed still answers 503.
  
  The ServiceWorker that runs `installProjectRouter` now calls `skipWaiting()` on install and `clients.claim()` on activate (webrun-http-browser's dispatcher does), so a new version takes over open pages at once. A tab must be controlled by it to join: `joinProjectShards` asks the worker to claim the page and rejects with a `ServiceWorkerControlError` if that fails within 30 s. It now uses the given worker's registration, so a page outside the worker's scope fails with that error rather than waiting forever.
  
  `CellRouter`, `createShardWorker` and `shardRouting` stay, for hosts other than a ServiceWorker (Node).
  
  A root project under Vite's dev server needs Vite's own paths (`/@fs/`, `/@vite/`, `/node_modules/`…) in `passthrough`, because a controlled shard worker's module imports reach the ServiceWorker too. That was already the case.
- 171a61f: The ends of a `WebSocketPair` are webrun-http-browser's `ServerWebSocket`, configured for workerd's semantics: either end may `send()` before `accept()`, a close without a code reports 1005, the heartbeat watch starts with the first ping, a closing end still delivers messages, and `goAway()` closes with 1001. The frame protocol over the MessagePort is the package's, so a page's `WebSocket` and a shard's socket speak the same protocol as any other webrun-http-browser server. The public API of `WebSocketPair` and its ends does not change.

### Patch Changes

- e0d29c2: A bucket's `close()` waits for a lease renewal that is already on its way to the bucket before it removes the node's lease record, and starts no renewal after. Before, such a renewal could write the record back after the delete, so the node's cells stayed "owned by a live node" until the lease ran out (10 s by default) and the next node could not take them over. The browser partyserver test now restarts on the default lease with no wait, where it used a 1 s lease that made it fence itself under load.

## 0.3.0

### Minor Changes

- f3621be: The HTTP links between a page, its shard workers and the ServiceWorker (`serveRuntime`, `connectRuntime`, `linkOverPort`, `serveHandlerOverPort`) are `@statewalker/webrun-http-browser`'s (`connectHttpLink` / `serveHttpLink`, 0.7.1), which give every exchange's multiplexed port back however it ends; cellb's own draining around them (`fetchClosing`, `servingClosing`) goes. With them come: a handler that answers first and reads the upload afterwards gets all of it, an aborted request to a handler that never answers gives its port back at once, and a request in flight when a link is closed fails (with webrun-http-browser's `LinkLostError`) instead of hanging. One behaviour change: once a response is out, a request body the handler took and stopped reading is abandoned after 30 s with no read pending (webrun-http-browser's `requestIdleMs`, not configurable through cellb yet); a handler that keeps reading keeps it. The ceiling stays 4096 requests in flight per link. Requires webrun-http-browser 0.7.1, webrun-http-streams 0.3.1, webrun-rpc 0.5.1 and webrun-streams 0.2.3.

### Patch Changes

- f334946: A WebSocket that celld tunnels to a cell cellb owns opens again when the cell picks a subprotocol: the bridge's socket to the cell now asks for the subprotocols the far client offered. With webrun-http-browser's client (a client refuses a subprotocol it did not ask for), such a socket failed with 1006. The bridge also drops malformed or (case-insensitively) duplicate subprotocols from the far client's `Sec-WebSocket-Protocol`; if the socket still cannot be made, it answers 400 and closes the cell's port instead of hanging.
- af8397e: WebSockets into a loaded Worker (Worker Loader) no longer go through the isolate's multiplexed
  port: a 101 answer hands the host the socket's own MessagePort, transferred, so its frames go
  straight to the isolate. One isolate now holds any number of open sockets (it refused the
  1,024th), with lower latency and more throughput (bench/README.md: echo p50 0.14 → 0.10 ms on
  Node and 0.2 → 0.1 ms in Chromium; 64 KiB messages 65 → 192 MB/s on Node, 68 → 114 MB/s in
  Chromium). The isolate's multiplexer allows 4,096 ports at once (for fetches and upgrades in
  flight), as cellb's other port links do; `globalThis.__cellbMaxPorts` overrides it. When a
  runtime closes, each isolate closes its sockets with 1001 before it ends. An upgrade into an
  isolate fails when its port closes without an answer, instead of staying pending.
- 2abcc32: `createWebSocketClass` is `@statewalker/webrun-http-browser`'s client (0.7.1), and the frames a socket's MessagePort carries are that package's: the server end acknowledges the bytes it dispatched (`{ t: "a", n }`) rather than one message per ack. The ends of a `WebSocketPair` stay cellb's, with workerd's semantics. Over cellb's own client, sockets gain a close-handshake timeout (`closeTimeoutMs`, default 5 s: a server that never echoes the close frame ends the socket with 1006 instead of leaving it closing) and sends that keep their order behind a `Blob`. `heartbeatMs: 0` still turns the heartbeat off (the client pings once, announcing a period the server end does not watch), `timers` may still pass only `setInterval`/`clearInterval`, a relative url still resolves against `http://localhost/` where there is no page, and duplicate subprotocols are still refused case-insensitively. One change: `close()` while the socket is still connecting fails it, as WHATWG says — `error`, then `close` with 1006 — where cellb's client sent the given code once connected. The server end keeps the heartbeat period of the client's first ping: the package's client announces a longer one when its page turns hidden, which a closing tab does on its way out.

## 0.2.0

### Minor Changes

- 9f4a14d: **Breaking:** `createProjectSite` moves to its own entry point, `@statewalker/cellb/site`, and `@statewalker/cellb/browser` no longer exports it. Its compiler, `@statewalker/webrun-modules` (with lightningcss-wasm and @jspm/core), `@statewalker/webrun-site-builder` and `@statewalker/webrun-site-host` become optional peer dependencies. A plain install goes from 52 MB to 19 MB on disk (41 MB to 12 MB of files), and an app that imports only `@statewalker/cellb/browser` no longer ships lightningcss-wasm's 16 MB `.wasm`.
  
  Migration, for projects that build a site in the browser: install `@statewalker/webrun-modules` and `@statewalker/webrun-site-builder` (and `@statewalker/webrun-site-host`, which hosts the site in a ServiceWorker) and import `createProjectSite` from `@statewalker/cellb/site` instead of `@statewalker/cellb/browser`.

### Patch Changes

- a76f040: `runtime.close()` shuts down in order instead of closing the databases under running code: it aborts the signal of the requests in flight (the Worker's and its Durable Objects', as when a client goes away on Cloudflare, so long polls and SSE streams end), lets events still running and `waitUntil` work finish within `closeGraceMs` (default 2 s), including the calls they make to other objects (a queue's delivery to its consumer, say), then takes the final backups and closes. A closed runtime answers requests with 503 and opens no cell again (it reopened them on storage that was closed or already another runtime's); an object's code still running fails with `ObjectClosedError` instead of SQLite's "DB has been closed".
- 627ef5f: `parseJsonc` is exported from `@statewalker/cellb`: a browser host that fetches or imports a
  project's `wrangler.jsonc` can read it (comments and trailing commas) as `loadNodeProject` does.
- b423782: Node: code loaded through a Worker Loader binding (`env.LOADER.get(…)`) now runs from the published
  package. Its `cloudflare:workers` module pointed at `cloudflare-workers.ts`, which exists only in
  the sources, so every loaded Worker failed to build with `Could not resolve "./cloudflare-workers.ts"`.
  
  A project runtime's `close()` now ends the isolates of its loaded Workers (a worker thread on Node,
  a Dedicated Worker in a browser). On Node, an isolate's port kept the process alive after `close()`.
- 17b4df3: Depends on `@noble/hashes` 2 (from 1.8).
- c9c1441: partyserver (cloudflare/partykit) runs on cellb unchanged, including Servers loaded at run time
  through a Worker Loader and run as facets, on Node and in browsers:
  
  - A WebSocket upgrade reaches a loaded Worker and its facets: it crosses into the isolate on a
    channel of its own (a fetch crosses as HTTP/1.1, which drops `Upgrade`), and the 101 answer's
    socket is relayed back. In a browser, a facet stub's `fetch` keeps `Upgrade` and
    `Sec-WebSocket-*`, which a copied `Request` drops.
  - A loaded Worker's realm has the Workers globals (`WebSocketPair`, a `Response` that takes
    `{ status: 101, webSocket }`, `Request`, `WebSocket`) as free names, on Node and in browsers.
  - `ctx.facets.get(name, () => ({ class, id }))` gives a facet of loaded code that `id` (its
    `ctx.id.name`, partyserver's `this.name`), as it already did for local classes.
  - Frames a server sends before its 101 response is handed over (partyserver greets the socket in
    `onConnect`) are no longer dropped: `takeClientPort` hands them to the new holder first.
  - Two facets of loaded code given the same `id` keep their own object and storage (the id is
    their `ctx.id` only).
  - An upgrade's port into an isolate closes when the upgrade is refused or fails, and a socket's
    relay closes with its closing handshake; a 204/205/304 answer has no body; an error that
    cannot be copied crosses as its name and message.
  - When a runtime closes, the sockets open into its loaded Workers close with 1001.
- ce02a5f: Cells in SQLite WASM (OPFS pools, LTX files, IndexedDB and in-memory cells) take about half the memory: each connection runs without lookaside, and a new cell database gets 4 KiB pages, celld's page size, instead of SQLite WASM's 8 KiB. A connection with a small table goes from about 258 KiB to about 120 KiB of the worker's SQLite heap (at most 2 GiB), so about twice as many cells can be open in one worker. A database that already holds data keeps its page size.

## 0.1.1

### Patch Changes

- 991f9db: `loadNodeProject` with `nodejs_compat` under plain Node: CommonJS dependencies of a Worker can `require()` Node's built-ins (mime-types requires `node:path`), as under workerd's nodejs_compat. The ES module bundle gets a `require` made with `createRequire`; before, it failed with `Dynamic require of "node:path" is not supported` outside vitest, whose module runner provided one.
