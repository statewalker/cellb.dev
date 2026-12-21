# Compatibility with celld

celld (denoland/celld) runs Cloudflare Workers projects on a fleet of servers that share one bucket.
CellB answers the same requests the same way, and stores cells the same way, so one cell can be
served by celld, then by CellB in Node or a browser, then by celld again. This page lists what is
identical, how it is checked, and where the two still differ. The pinned celld version is 0.6.3.

celld is deprecated: CellB's target is full compatibility with workerd, and where workerd and celld
differ CellB follows workerd. So KV, Queues and Workflows run workerd's own engines, and their data
no longer moves between celld and CellB ([below](#bindings-keep-cellds-storage)). celld's storage
format is deprecated with it: CellB keeps new data in workerd's format, and celld's only where it
is named or found, a celld fleet's bucket or data an older CellB kept in it (CellB 0.29's
default), with a warning until it can be converted
([Storage formats](workerd-format.md#choosing-one), [cellb.dev#326](https://github.com/statewalker/cellb.dev/issues/326)).

## Features at a glance

| Feature | celld 0.6.3 | CellB, Node | CellB, browsers | How CellB is checked |
|---|---|---|---|---|
| Workers (stateless handlers) | supported | yes | yes | `hello`, `webapi`, `router`, `body` |
| Durable Objects / cells | supported | yes, same storage format where named or found (deprecated; new data is workerd's) | yes, the same | `counter`, `rpc`, `alarm`, workerd's tests; cells cross celld ↔ CellB |
| Durable Object facets | supported | yes | yes | `facets`, `facets-api` |
| KV | supported | yes: workerd serve's service and storage (celld's cells are moved once) | yes | `kv`, `kv-values`, `kv-details` (judged by `workerd serve`) |
| Queues | supported | yes: workerd serve's service and storage (celld's cells are moved once) | yes | `queues`, `queues-api`, `queues-details` (judged by `workerd serve`) |
| D1 | supported | yes (workerd's own D1) | yes | `d1`, D1 migrations |
| R2 | supported | yes, celld's bucket layout | yes | `r2`, `r2-api`, `r2-advanced` |
| Workflows | supported | yes, workerd's engine: instances do not move between celld and CellB | yes | `workflow`, `workflow-api`, `workflow-engine`, `workflow-restart`, judged by `workerd serve` |
| Cron triggers | supported | yes | yes | `cron` |
| Static assets | supported | as workerd serve, which differs from celld (ranges, 404 and 405 answers, `.assetsignore`) | yes | `static-assets`, `assets-api` |
| Dynamic Workers (Worker Loader) | supported | yes, a worker thread each | yes, a Dedicated Worker each with `isolateScript` (the browser `loadProject` sets it; otherwise the project's realm, [Security](security.md#which-entry-points-isolate-loaded-workers)) | `dynamic-worker-tails`, the Worker Loader scenarios |
| WebSockets, hibernation | supported | yes | yes, over MessagePorts | `wsecho`, `wsclient`, `ws-details`, `wd-websocket-*`, judged by `workerd serve` |
| Vectorize-style search | example | yes | yes | `vectordb` |
| Module rules (`.wasm`, `rules`: `CompiledWasm`, `Data`, `Text`) | wrangler bundles them | yes, inlined in the bundle | yes, from `cellb build` (not with `compile`, the site path or `cellbHostModule`) | `p42-module-rules`, `load-project.spec` |
| Workers AI (`ai` binding) | no binding (the `pi` example builds its own adapter) | yes, on an OpenAI-compatible endpoint the host adapter names | yes | `p14-workers-ai`, Flue's `cloud` agent |
| Browser Run (`browser` binding) | no binding | yes, on a CDP browser endpoint the host adapter names (Kitesurf), [Browser Run](services/browser-run.md) | yes | `p95-browser-run`, `p95-browser-run-kitesurf` |
| Python Workers (Pyodide) | supported | no, out of scope ([Gaps](gaps.md)) | no | not run |
| Containers | experimental (Docker or Podman) | experimental: `ctx.container` on the host's engine (Wasmer or Lifo, `@statewalker/cellb-containers`) with an image under `cellb.containers` ([Containers](services/containers.md)); reported without either | experimental, the same, in workers | `packages/containers` tests and Chromium e2e; celld's `container` example as `examples/python` |
| Agent frameworks: Flue, pi, opencode | examples (`pi`, `opencode` need the network) | yes, offline against a fake model | Flue | `examples/flue`, `examples/agents` |

## The same request gets the same answer

A project that runs on celld (`wrangler.jsonc` plus its `main`) loads unchanged with
`loadNodeProject` or `browserProjectRuntime`. The conformance corpus runs every project on CellB
and compares transcripts and user logs with workerd's ([Conformance](conformance.md)); where celld
answers otherwise, CellB answers as workerd. Behaviours that only show in those transcripts:

- An uncaught error answers as workerd serve does: `500`, no `content-type`, body
  `Internal Server Error`, with `Uncaught <stack>` on stderr (celld answers
  `Worker failed: rejected: <name>: <message>` as JSON). After `ctx.passThroughOnException()` the
  500 has no body. A handler returning something other than a `Response` fails with workerd's
  `TypeError: Incorrect type for Promise: the Promise did not resolve to 'Response'.` (celld sends
  it as text with status 200).
- An inbound request has `request.cf` set to `{ clientIp }`, the peer's socket address with its
  port (`127.0.0.1:52144`), as workerd serve gives it (celld: `{}`); without a peer (in-process,
  in a browser) `127.0.0.1:0`.
- Non-JS imports follow wrangler's module rules: `import mod from "./add.wasm"` (or
  `./add.wasm?module`) is a compiled `WebAssembly.Module`, as workerd's `CompiledWasm`; `.bin` is an
  `ArrayBuffer` (`Data`); `.txt`, `.html` and `.sql` are strings (`Text`, a BOM kept). The project's
  own `rules` come first, parsed as wrangler does: the first rule of a type without
  `fallthrough = true` closes it, and later rules of that type are dropped with a warning. Other
  rule types (`PythonModule`, a typo) are listed in `unsupported`. `loadProject` on Node and
  `cellb build` inline the bytes as base64 (about 1.33 times the file), so a built folder stays one
  self-contained `worker.js`; a wasm is compiled synchronously when its module is evaluated, as
  workerd imports one (a top-level await would make every importer async, and esbuild's async
  module inits deadlock on circular imports). The rules do not apply to sources compiled
  in a browser (`compile: "bundle"` or `"site"`, `createProjectSite`/`siteCompiler`), nor to
  bundles made with `cellbHostModule` by Vite or another bundler: use that bundler's own wasm or
  raw-import plugin there.
- A promise the Worker leaves rejected concerns the Worker, not the host. celld ignores it and
  workerd logs it. On Node, where the Worker shares the host's process, CellB sends it to
  `onUnhandledRejection` (default: one line on stderr, outside the Worker's console) instead of the
  process's `unhandledRejection` listeners. As in workerd, the Worker's global
  `addEventListener("unhandledrejection" | "rejectionhandled", ...)` sees them first (in Node and in
  browsers); `preventDefault()` keeps them from `onUnhandledRejection`.
- Errors crossing a Durable Object stub (`fetch()` and RPC), a call into a `WorkerEntrypoint`
  (`ctx.exports`, a loaded Worker's entrypoint) or an `RpcTarget` cross as workerd serializes
  them, in the mode the callee's compatibility settings choose
  ([Gaps](gaps.md#other-gaps)). Before 2026-04-21 (or with `legacy_error_serialization`) what is
  thrown is rebuilt from its description: the standard error classes (`TypeError`, `RangeError`,
  ...) keep their class, any other becomes an `Error` whose message is `<name>: <message>`, own
  properties such as `code` are dropped, and a result keeps its stack and `cause`. From
  2026-04-21 (or with `enhanced_error_serialization`) every error keeps its name and own
  properties but not its stack. Either way a thrown error is marked `remote: true`, and so is
  what workerd raises in the callee (a missing method or `fetch()` handler, an answer that is no
  `Response`). An error a Durable Object's RPC method throws also names the object
  (`durableObjectId`): in enhanced mode only, except through an `RpcTarget` the object returned,
  whose errors name it in both modes. (celld wraps a fetch handler's error as
  `rejected: <name>: <message>`, and keeps a loaded Worker's error's own properties.) A missing
  RPC method is workerd's `The RPC receiver does not implement the method "<name>".`
- SQL refusals use workerd's wording (`no such table: _cf_KV: SQLITE_ERROR`,
  `access to _cf_KV.scope is prohibited: SQLITE_AUTH`, workerd's text for `BEGIN`/`SAVEPOINT`);
  `sql.exec()` with several statements returns the last statement's cursor, as workerd.
  `sql.ingest()` keeps celld's `not authorized`. SQLite's own errors carry workerd's code
  suffix (`no such table: t: SQLITE_ERROR`, `database table is locked: SQLITE_LOCKED`).
- D1 answers as workerd serve's, not celld's: `exec()` runs one statement per line (celld split by
  SQL syntax, so celld's `d1` example fails), results carry workerd's `meta`, sessions get
  workerd's bookmarks (celld: `celld:primary`), and refusals use workerd's wording
  ([D1](services/d1.md)).
- Durable Object bookmarks follow workerd serve: `getCurrentBookmark()` counts commits,
  `getBookmarkForTime()` and `onNextSessionRestoreBookmark()` refuse (no point-in-time recovery).
- KV, Queues and R2 errors carry workerd serve's messages and limits, not celld's: `KV PUT failed:
  400 …`, `Queue send failed: Payload Too Large`, `<op>: <message> (<code>)` for R2 (celld says
  `R2 <op> (binding <NAME>): …`), with workerd's checks (a Queue takes any delay, KV refuses `"."`),
  message ids of 32 hex digits and `bytes` bodies as an `ArrayBuffer` in `queue()`
  ([KV](services/kv.md), [Queues](services/queues.md), [R2](services/r2.md)).
- A `WebSocketPair` end refuses `send()` before `accept()` with a TypeError, as workerd does
  (celld queues the frame), and a stub's `fetch()` answered with a WebSocket to a request without
  `Upgrade: websocket` rejects with workerd's TypeError (celld's is an Error).
- WebSockets otherwise follow workerd where celld differs: `send(Blob)` sends the Blob's bytes
  (celld sends `"[object Blob]"`), the `onX` attributes are event handlers, `accept({
  allowHalfOpen: true })` keeps an end CLOSING after the peer's close, and `send()` on a
  `new WebSocket()` while CONNECTING throws TypeError (InvalidStateError with `pedantic_wpt`).
- `WebSocketPair` ends start with `binaryType` `"blob"` when the project sets
  `websocket_standard_binary_type`, `"arraybuffer"` otherwise (loaded Workers always get the
  latter). `webSocketMessage()` of a hibernatable socket always receives an `ArrayBuffer`.

## The same cell is stored the same way

| Layer | celld | CellB |
|---|---|---|
| Object ids | namespace key `cells:v1:<len(script)>:<script>:<class>`; key = SHA-256(namespace key); id = HMAC(key, name)[0..16] ‖ HMAC(key, first half)[0..16] | the same bytes, computed synchronously |
| Fleet-wide namespaces | KV, D1 and Queues use keys that do not depend on the script | the same for D1; KV and Queues use workerd serve's (`KVNamespace`, `QueueShard`), which do not depend on the script either |
| Internal tables | `_cf_KV(scope, k, v)`, `_cf_ALARM`, `_cf_METADATA(scope, actor_name)`, `_cf_FACETS`, `_cf_WAKE` and their triggers | the same DDL, plus CellB's own `_cf_LOG` (the changeset log's sequence) |
| Stored values | V8 serialization, version 15 | a TypeScript V8 serializer, byte-identical to Node's on the tested corpus |
| Logs | LTX v3, legacy LZ4 frames, header flag `NO_CHECKSUM`, rolling checksums 0 | the same; the header of a re-encoded celld file is byte-identical |
| Generations | one per owner epoch, starting with a snapshot at TXID 1; restore reads the newest | the same |
| Facets | a database and LTX stream each, at `cells/<root>/facets/<SHA-256(name)[0..16] hex>/ltx/…`, the root's epoch | the same; rows are rescoped to the current run on open |
| Object names | `_cf_METADATA.actor_name` restored as `ctx.id.name` when woken by id | the same |
| Ownership | `own.json` CAS per cell, `nodes/<node>.json` per node, `wake/` index, waker role | the same ([Ownership & durability](ownership-and-durability.md)) |

This is CellB's celld storage format, which is deprecated: CellB keeps new data in workerd's
([Storage formats](workerd-format.md#choosing-one)), and keeps this one where it is named
(`celldBucket`, `format: "celld"`, `cellb serve --format celld`) or found: a bucket that holds a
celld fleet (`cells/`, `nodes/`, `wake/`), or a data directory or OPFS pool whose objects' ids are
celld's, as CellB 0.29 and earlier wrote them by default. Such data keeps working, with one
warning per storage, until it can be converted (cellb.dev#326). A cell moves between celld and
CellB through one bucket in both directions without conversion. A converted cell would no longer
be byte-identical, and restore bugs would hide in the converter. A new bucket that celld nodes are
to share must name celld's format, for CellB writes workerd's otherwise.

## Bindings keep celld's storage

| Binding | Where its data lives | Implementation |
|---|---|---|
| D1 | a cell `__D1Database:<id>` with the application's tables directly in its SQLite | workerd's D1 Worker and D1 client (both vendored); the same layout as celld's and Miniflare's simulator, in celld's namespace (in workerd's storage format: workerd serve's, `D1Database`) |
| R2 | directly in the fleet bucket at `r2/<bucket>/<key>`, metadata in the user-metadata entry `celld-r2`, with an MD5 for a single-request write and none for a multipart object. An open multipart upload: celld keeps it in the memory of the node that opened it; CellB keeps its parts in the bucket under `r2-uploads/<bucket>/<uploadId>/` | CellB's R2 binding on celld's layout |

`e2e/p11f-celld-one-bucket.test.ts` moves each of these bindings' data celld → CellB → celld
through one bucket. R2 objects written by `put` and by multipart upload cross both ways with their
metadata.

KV, Queues and Workflows are the exceptions, since celld is deprecated: CellB runs workerd's own
services, not celld's, in both storage formats, so a KV namespace, a queue and a Workflow instance
keep workerd serve's records (KV's and Queues' at `workerd serve`'s paths under the data directory;
on a fleet's bucket, KV's values over 64 KiB below `services/kv/`, as a workerd cluster keeps them in
its own) and do not move between celld and CellB through a bucket. KV and queue data an older CellB kept in
celld's cells moves into workerd's services once, when the project first opens, from a data
directory, from a fleet's bucket, where each old cell's owner moves it, or from an LTX store,
row by row: what workerd's services cannot take stays in the old cell, named in a warning
([KV](services/kv.md), [Queues](services/queues.md), [Workflows](services/workflows.md)). So a
CellB node must not join a celld fleet whose KV namespaces or queues celld nodes still use: once it
can take their cells it moves them, and celld nodes then read them empty; while a celld node holds
one, the CellB node's own calls to that namespace or queue fail.

Without a celld fleet's bucket, R2 runs on workerd's engine: in the project's state directory, or
in a workerd cluster's bucket below `v1/services/r2/`, where CellB 0.29's `r2/<bucket>/` moves
([R2](services/r2.md)).

Miniflare's simulators differ from celld in error
messages, limits and listing, and store nothing in celld's layout. D1 is the exception: celld's D1
cell, Miniflare's simulator and workerd's D1 object share one layout (the application's tables in
the object's SQLite), so CellB runs workerd's.

## A mixed fleet: CellB as a celld peer (Node)

celld nodes reach a cell's owner through celld's peer protocol (version 5). CellB implements both
sides on Node:

- `startCelldPeerServer({ runtime, store, node })` serves `GET /peer/tunnel` (`Upgrade:
  celld-tunnel`, kinds `do` and `rpc`) and `/peer/probe`. Each request must be signed with the
  fleet's HMAC-SHA-256 secret (`fleet/peer-auth.json`), carry a timestamp within ±30 s and a nonce
  not seen before, and be addressed to this node. A node that does not own the cell answers `409`
  with `x-cells-route-error: stale-owner`.
- `bucket.advertise(addr)` puts the server's address in the node record, so celld routes requests for
  CellB's cells to it. The probe key is an Ed25519 key, and `celld diagnose --peer <node>` reports
  the CellB node as a signed direct probe.
- `celldPeers({ store, node })`, passed as `peers`, routes a CellB Worker's calls for a celld-owned
  cell through the tunnel. That covers fetch, RPC (V8-serialized) and WebSockets.

**CellB as a follower in celld's log tier.** In `CELLD_DURABILITY=fleet` (celld's default) a celld
node ships each commit's LTX segment to up to two followers, chosen among every live node record,
and acknowledges the write once they hold it on disk, before the bucket does. A CellB node with a
peer server (`cellb serve`, or `startCelldPeerServer({ follower: createLogFollower(...) })`) is
such a follower:

- `POST /peer/log/append` (`CLA1` frames of `CLE1` entries): it adopts a leader's epoch only when
  the leader's node record names it in an open log of that epoch, accepts entries strictly in
  sequence, and answers `{ok, end, epoch}` only after they are fsynced;
- `POST /peer/log/seal` fences the epoch for good and reports the held range; `POST
  /peer/log/tail` returns it (`CLT2`) to the node that recovers a dead leader;
- the leader's `truncate_to` drops what the bucket holds; a fragment the leader's record has
  closed (recovered, or a later epoch) is dropped every 10 minutes.

The segments are opaque to CellB (L0 LTX files it never reads). They live under `--data` (or a
directory of the node's own under the OS temp dir): give a disk that keeps what was fsynced,
because a celld leader acknowledges on it. A peer server without a follower answers the routes
with 404, and celld quarantines the node from its ensembles for 5 minutes at a time, its
acknowledgements falling back to the bucket meanwhile.

**CellB as a leader, and as a recoverer.** `cellb serve` leads a session of its own unless
`--durability bucket` (`CELLD_DURABILITY`, celld's default `fleet` otherwise), as a celld node
does:

- it recruits up to two live peers, celld or cellb, and opens epoch *n+1* in its node record
  (`log: {state: open, epoch, ensemble, active: false}`, by compare-and-swap through its lease)
  only once nothing it shipped is missing from the bucket;
- it ships each commit's L0 segment to every follower in order and acknowledges the commit when
  all of them hold it, or when its upload lands, whichever is first; `active: true` is applied in
  the record before the first acknowledgement a follower made; uploads stay in TXID order per
  cell, and one the followers acknowledged is retried until it lands;
- any failure degrades the epoch to the bucket's acknowledgements; a follower that cannot append
  (404) is left out for 5 minutes; `truncate_to` follows the bucket;
- SIGTERM stops the shipping, waits for the bucket and seals the session.

A dead leader's session (a celld node's or a cellb node's) is recovered when another node takes
one of its cells, as celld does at the takeover (`ensure_recovered`), and otherwise by a 30-second
sweep on every `cellb serve` node: claim the record (`recovering`), seal the
followers and read their tails, upload what the bucket lacks in TXID order, mark it `sealed`. An
active session needs one complete witness: while a follower that may come back cannot be reached,
the recovery waits; when none is left, the loss is recorded in `log/<session>.e<epoch>.loss.json`.
A session that left node bundles (`log/<session>/bundle/`, celld's tiering) is left to celld.
celld nodes recover dead cellb leaders the same way (e2e `p11n`: a cellb leader whose only
follower is celld, and a fleet of cellb nodes, each killed under load with acknowledged writes
only on its followers; none is lost).

CellB does not accept capacity hand-off (`/peer/handoff`). Its node record reports zero placement
weight and no paced hand-off, so celld neither hands nor rebalances cells to it. A node with a
peer server reports memory headroom: celld's first-readiness gate keeps a starting celld node
unready while a live peer reports pressure. A full celld node may route a new cell to it, which it
serves.

`cellb serve` (or `startFleetNode()` from `@statewalker/cellb/node`) puts the pieces together as a
fleet node, with celld's node flags and environment. On a bucket a celld fleet already holds it
takes celld's format from the bucket (with the deprecation warning); `--format celld` names it,
which a new fleet's bucket needs (else the node starts workerd's cluster):

```sh
AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… \
  cellb serve ./my-project --format celld --bucket s3://cells/fleet-a --endpoint http://127.0.0.1:9200 \
    --listen 0.0.0.0:8080 --internal-listen 10.0.0.5:7000
```

celld nodes and CellB nodes started this way on one bucket answer as one cluster: a request for
any cell, at any node, reaches the cell's one owner (e2e `p11k-hybrid-cluster` runs 2 + 2 nodes
under load, kills one of each, and checks that no acknowledged write is lost or repeated). What a
mixed fleet relies on:

- **The takeover recovery gate.** In celld's default `CELLD_DURABILITY=fleet`, a celld node
  acknowledges a write once its followers hold it, before it reaches `cells/<cell>/ltx/`. When it
  dies, its node record keeps `log.state` other than `sealed` until a running celld node has
  recovered the log into the cells' prefixes. CellB, like celld (`takeover_gate`), takes none of
  its cells before then: the node that takes one recovers the session first (celld's
  `ensure_recovered`), so a crashed node's cells answer again once its lease has run out (about
  10 s) rather than at the next recovery sweep (up to 30 s later). Meanwhile requests for them
  answer `DurableObjectRoutingError`.
- **An unreachable owner** answers as on celld: `DurableObjectRoutingError: The Durable Object owner
  is currently unreachable`, until its lease expires and the cell moves.
- **The fleet's peer secret** (`fleet/peer-auth.json`) is created by the first node of either
  runtime, with a create-only write.
- **Leaving.** SIGTERM drains the node's requests in flight, releases its cells while its peer
  server still answers (a request routed to it meanwhile is told to re-resolve the owner), then
  deletes its node record, so the other nodes take its cells at once.

## Where celld is followed, and where it is not

CellB follows celld, including its deviations from Cloudflare, with these exceptions:

| Behaviour | celld 0.6.3 | CellB |
|---|---|---|
| Static assets | celld's asset server (a nested `dir/index.html` and paths ending in `/` not served, `Range` answered with 206) | workerd serve's ([Static assets](services/static-assets.md)); judged against workerd's recording |
| `SELECT` from `_cf_METADATA` | reports `.scope` | reports `.key` |
| A column named `_cf_col`, `ALTER TABLE … RENAME TO _cf_t2` | allowed | rejected |
| `new Response("text")` | no `Content-Type` | `text/plain;charset=UTF-8`, as Fetch adds it; aligned in the comparison |
| R2 ETags in `celld dev` | a store generation number | the store's etag; compared by type |
| `storage.put()` of a `ctx.exports.X({ props })` stub or class handle | refused (`function () {} could not be cloned.`) | stored as a V8 host object, as on workerd; celld cannot read it back |
| An `RpcTarget`, function or stub passed through a stub, or into a loaded Worker's `env`, `props` or arguments | refused (`RPC stubs cannot cross isolate boundaries yet.`, `function () {} could not be cloned.`, `Worker Loader env supports only Service Binding capabilities.`) | passed by reference, as on workerd; judged against workerd's recording ([Conformance](conformance.md#what-the-workerd-judged-corpus-covers-that-celld-refused)) |

A Durable Object that keeps out of `_cf_` names sees no difference in the stricter rows.

## What breaks

- **celld reports `ltx file corrupted`** on files another writer produced with header flags 0 and
  zero rolling checksums. CellB writes `NO_CHECKSUM` whenever both checksums are 0; a writer that
  does not cannot hand cells to celld.
- **celld takes over a cell that a live CellB node owns.** That happens only when the node record
  has no address or lacks a field celld decodes, because celld then treats the owner as dead. CellB
  always writes a complete record with an address.
- **celld logs `celld ownership record lost`, and CellB throws `OwnershipRecordLostError`**: see
  [Ownership & durability](ownership-and-durability.md#what-breaks). `celld dev` with a lost
  record reports it and never becomes ready.
- **An R2 multipart upload opened on one runtime cannot be finished on the other.** celld keeps an
  open upload in its node's memory and answers `R2 multipart upload <id> is not open on this node:
  celld can resume an upload within the node that created it, not across nodes or restarts`; CellB
  answers `completeMultipartUpload: The specified multipart upload does not exist. (10024)` for an
  upload celld opened. Complete an upload on the runtime that opened it; the finished object then
  reads on both.
- **Renaming the project's `name` makes every Durable Object start empty.** Ids derive from the
  script name. The old cells are still in the bucket, under their old keys.
- **Node's HTTP server rejects celld's inner RPC requests** with `400`: they carry no `Host` header.
  `startCelldPeerServer` accepts them; another server in front must too.
- **`celld diagnose --peer` reports the probe as failed** on a host whose WebCrypto lacks
  Ed25519. The node record then carries a random key that cannot sign.
