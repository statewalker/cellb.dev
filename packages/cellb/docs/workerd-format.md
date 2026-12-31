# Storage formats: celld's or workerd's

CellB keeps a Durable Object's state in one of two formats: workerd's, for new data, or celld's,
which is deprecated and kept for data already in it ([Choosing one](#choosing-one)). The format
decides three things at once, so an object written by one runtime reads the same in the other:

| | `workerd` (new data) | `celld` (deprecated) |
|---|---|---|
| Ids (`idFromName`) | workerd's `uniqueKey`, `<script>-<Class>` | namespace key `cells:v1:<len>:<script>:<Class>` |
| Tables in the object's database | `_cf_KV(key, value) WITHOUT ROWID`, `_cf_METADATA(key, value)` with the alarm at key 1 in nanoseconds | `_cf_KV(scope, k, v)`, `_cf_ALARM`, `_cf_METADATA(scope, actor_name)`, `_cf_WAKE`, `_cf_FACETS` |
| Data directory, OPFS pool | `workerd serve --data-dir`'s: `<script>-<Class>/<id>.sqlite`, `metadata.sqlite`, `cache/`, the services' `d1/`, `kv/`, `queues/` | a flat file per object, `<Class>_<id>.sqlite` (KV and Queues as in workerd's) |
| Bucket layout | `workerdBucket`: `v1/do/<ns>/<id>/leader.json`, snapshots and per-commit batches of SQLite pages, gzipped Cap'n Proto | `celldBucket`: `cells/<Class>:<id>/own.json`, LTX files |

Both derive ids the same way (HMAC-SHA-256 keyed by the SHA-256 of the namespace key); only the
key differs. KV values are V8-serialized in both.

The workerd layout is workerd 1.20261217.1's, unchanged since 1.20261207.1, which renamed an
object's ownership record from `own.json` to `leader.json` (same fields: `node`, `epoch`, `from`)
and reads no `own.json`, so objects a 1.20261129 cluster left in a bucket start empty on it
([cellb.dev#410](https://github.com/statewalker/cellb.dev/issues/410)).
CellB keeps such objects: when an object has no `leader.json` but an `own.json` (CellB 0.17 to
0.22 wrote one too), a node takes it over from that record, at its next epoch and recovering its
last session, unless a live node holds it. It advances `own.json` to the same claim before it
writes `leader.json`, so a node still on an older CellB sees the object was taken over. Upgrade a
cluster's nodes together: an older node reads only `own.json`.

## Choosing one

New data is kept in workerd's format. celld's format is deprecated: CellB still reads and writes
it, so data already kept in it stays in it, but it is to go once such data can be converted
([cellb.dev#326](https://github.com/statewalker/cellb.dev/issues/326): an object made by
`newUniqueId()` in celld's format has an id workerd's format does not accept). A runtime's format
is, in order (`src/core/storage-format.ts`):

1. its `format` option, or its storage's own (`celldBucket` is celld, `workerdBucket` is workerd);
2. the format of the data it finds: in its data directory (`loadProject(dir, { data })`,
   `cellb serve --data`; a project's threads, `startProjectShards`, decide together over
   `data/s<i>`), its OPFS pool (a project's browser shards decide together over their pools), or
   its bucket (a fleet node's, a browser's `s3`, `opfs`, `idb` or `store`);
3. `CELLB_STORAGE_FORMAT` (`celld` or `workerd`, Node), which also lets one test suite run in both;
4. workerd's.

Data found in celld's format keeps it, and each such storage logs one warning (the host's `log`,
else the console) that names it and says how to keep it without the warning: name the format
(`format: "celld"`, `cellb serve --format celld`). Data of both formats is refused until the
format is named. CellB writes no marker of its own to tell: a data directory in workerd's format
stays byte for byte `workerd serve`'s. What tells them apart:

- A data directory or an OPFS pool in workerd's format holds `workerd serve`'s layout: a
  directory per namespace (`<script>-<Class>/<id>.sqlite`, `metadata.sqlite`, `<id>.facets`),
  `cache/` from the start, `d1/`, `cron/`, `workflows/`, a cluster node's `do/` and
  `__cellb-copies.sqlite`.
- In celld's format an object's database is a flat file, `<Class>_<id>.sqlite`, and so it was in
  both formats up to CellB 0.30 (whose default was celld's). The id tells the format: its second
  half authenticates the first under the namespace key, which differs by format.
- `files/`, `r2/`, `kv/` and `queues/` tell nothing (R2, KV and Queues run workerd's engines in
  both formats), nor do CellB's other flat files (D1's cells, the alarm index, the class
  migration record). A store that holds only those, as one CellB 0.30 started but wrote no object
  to, is taken as celld's, 0.30's default, unless `CELLB_STORAGE_FORMAT` names one.
- A bucket holds celld's fleet (`cells/`, `nodes/`, `wake/`) or workerd's cluster (`v1/`); `r2/`
  is both formats' (CellB 0.30 kept R2 there in either; a workerd cluster's R2 is now below
  `v1/services/r2/`, where its `r2/` moves). A fleet node on a bucket that holds neither starts
  workerd's cluster, which needs the cluster key (`--cluster-key`, `WORKERD_CLUSTER_KEY`), unless
  celld's format is named.

A `CellRouter` sees no data: its `format` is the one the shards keep (default: workerd's, unless
`CELLB_STORAGE_FORMAT=celld`). A project's browser shards (`startProjectShards`,
`joinProjectShards`, a fragment's shards under `joinFragmentShards`) each hold their own pool and
read the others' file names without opening them (`src/adapters/opfs-pool-names.ts`), so that a
shard whose pool is empty keeps celld's format beside a shard whose pool holds it: every shard
computes the same ids. The first shard warns, once for all. The LTX stores (a browser's `{ ltx }`
bucket, `startProjectShards`' `files`) are celld's format only.

```ts
// Node: objects on an S3 bucket that workerd instances share.
import { s3ObjectStore, workerdBucket } from "@statewalker/cellb";
import { loadProject } from "@statewalker/cellb/node";
const bucket = workerdBucket(s3ObjectStore({ endpoint, bucket: "b", prefix: "app", ...keys }), {
  scriptName: "my-worker", // the wrangler `name`: workerd's uniqueKey is <name>-<Class>
});
const project = await loadProject("./my-worker", { bucket });

// Browser (loadProject from "@statewalker/cellb/browser"): the same layout in OPFS, IndexedDB or S3.
const inTab = await loadProject("/apps/my-worker/", {
  bucket: { opfs: "fleet", node: "tab-1", format: "workerd" },
});

// No bucket: workerd's ids and tables in the local SQLite files only (the default for new data).
const local = await loadProject("./my-worker", { data: "./data" });

// Data an older CellB kept in celld's format, kept so without the deprecation warning.
const kept = await loadProject("./my-worker", { data: "./old-data", format: "celld" });
```

## What a bucket holds, and for how long

Per object, as workerd keeps it: a snapshot of every database when a session opens, then one
batch per commit with only the pages it changed (each file gzipped Cap'n Proto). Once the batches
since the last snapshot are as large as it (or after `compactAfter`, 64), a new snapshot replaces
them and the files it covers are deleted; a clean stop folds the session into one snapshot; and
once a new session opens, every file of the older ones goes. A restore reads one snapshot and the
few batches after it.

The cells' SQLite files live on the node's persistent storage, never only in memory: an OPFS pool
in a browser (with any bucket, `idb` included; in memory only where OPFS has no synchronous
access), a directory on Node (`nodeSqliteOpener(dir)`). The bucket keeps no copy of them either:
commits ship the pages they changed, compaction snapshots the root's database from the runtime's
image (or, for an object with facets, rebuilds from the bucket's files, as workerd rebuilds from
its log), and a clean stop folds the session from the runtime's final image.

A node keeps its own copy of an object when it can vouch for it, as workerd skips the restore of
an object it held: after a clean release with every commit in the bucket, `workerdBucket` records
(in its `localCopies` store, beside the SQLite files: `<pool>-copies` in OPFS, a file in
`cellb serve`'s `--data` directory) the session and frame the copy holds. The next open, here or
after a restart, keeps the copy if the bucket shows that session still the last opened one and
nothing written past that frame, and uploads it as the new session's snapshot; otherwise it
restores from the bucket, so a copy left behind never wins over writes another node made. The
record is removed before the object writes again, so a crash never leaves a copy vouched for that
the bucket does not hold. Objects with facets are always restored. workerd keeps that record in
memory (its dormant objects); here it survives a restart.

## Sharing a bucket with workerd

`workerd serve --experimental wrangler.json --cluster-addr …` with `WORKERD_CLUSTER_BUCKET` set to
the same bucket and prefix forms a cluster with CellB nodes in this format:

- **Objects move** on a clean stop of their owner (it releases them: `leader.json` names no node) and
  when a dead owner's lease runs out (workerd's is about 20 s; `workerdBucket`'s `leaseTtlMs`,
  20 s by default). The next node to open one claims the next epoch and restores the last session.
- **Alarms move with them**: both runtimes keep workerd's alarm index (`v1/alarms/…`), so a node
  fires the alarms of a node that stopped or died with its objects idle (`ctx.id.name` included).
- **Live nodes reach each other's objects** over workerd's cluster port: an HTTP `CONNECT` with a
  MAC by the cluster key, then a Cap'n Proto RPC session (`src/workerd-peer/`): `fetch`, WebSocket
  upgrades and stub calls go to the owner, whichever runtime it is. Each call carries the name
  `idFromName()` was given, an empty one too (workerd 1.20261217.1), and the owner keeps it as
  `ctx.id.name` only if it hashes to the object's id.
- **Services keep their objects where the cluster does**: workerd's `bucket` services are the
  cluster's bucket below `v1/services/<path>/`, so KV's values over 64 KiB
  (`v1/services/kv/<namespace object id>/b/<random>`) and R2's objects
  (`v1/services/r2/<bucket>/<key>`, workerd's record in their metadata) are read by every node of
  either runtime, as a workerd cluster wires KV and R2 when it joins (`kv_services`, `r2_services`:
  [KV](services/kv.md), [R2](services/r2.md); `e2e/p11s-workerd-cluster-blobs.test.ts` shares one
  bucket with a real workerd node).
- **What CellB 0.30 kept apart moves in**: its D1 databases, KV namespaces and queues were objects
  of `<script>-__D1Database`, `<script>-__KvNamespace` and `<script>-__Queue`, which workerd does
  not read, and its R2 objects were in celld's layout (`r2/<bucket>/<key>`). A CellB node moves
  them into workerd's (`D1Database`, `KVNamespace`, `QueueShard`, `v1/services/r2/`) when it
  opens the project, each through its object's owner (R2 through an object of CellB's own,
  `CellbR2Move`, one per R2 bucket: [KV](services/kv.md), [Queues](services/queues.md),
  [D1](services/d1.md), [R2](services/r2.md)). workerd nodes see that data once a CellB node has
  moved it: a key a workerd node wrote first takes the moved value (an R2 object a workerd node
  wrote first stays, and the old one is kept, with a warning), and a database is not moved into
  one a workerd node already gave tables. Upgrade a cluster's CellB nodes together: a CellB 0.30
  node goes on using the old objects.

```ts
// Node: a CellB node in a workerd cluster.
import { s3ObjectStore, workerdBucket } from "@statewalker/cellb";
import { loadNodeProject, nodeSqliteOpener, startWorkerdClusterPort, workerdPeers } from "@statewalker/cellb/node";
const bucket = workerdBucket(s3ObjectStore({ endpoint, bucket: "b", prefix: "app", ...keys }), {
  scriptName: "my-worker",
});
const peers = workerdPeers(bucket, { key: process.env.WORKERD_CLUSTER_KEY, scriptName: "my-worker" });
const { runtime } = await loadNodeProject("./my-worker", {
  openSql: nodeSqliteOpener("./data", { pageCapture: true }),
  storage: bucket,
  peers,
});
await startWorkerdClusterPort(runtime, bucket, { key: process.env.WORKERD_CLUSTER_KEY, port: 7000 });
```

Or, from the command line, next to `workerd serve` nodes:

```bash
WORKERD_CLUSTER_KEY=… WORKERD_CLUSTER_BUCKET=s3://b/app AWS_ENDPOINT_URL=… \
  cellb serve ./my-worker --format workerd --listen 0.0.0.0:8080 --internal-listen 10.0.0.2:7000
```

A browser is a node too, and so is a worker or any runtime instance without sockets. It cannot open or
accept TCP connections, so it reaches the cluster through a relay (`src/workerd-peer/relay.ts`):
- one webrun-rpc port multiplexer runs over a webrun-wire message pipe, whether a WebSocket, a
  MessagePort to a page, worker or ServiceWorker that holds one, or another webrun-wire adapter;
- each session to a peer, and each peer connecting back, is one port;
- the relay pipes the bytes to TCP and holds no key: the node makes and checks the CONNECT's MAC
  itself (`src/workerd-peer/connect.ts`).

`serveClusterRelay(pipe)` serves the relay on Node over any pipe; `attachClusterBridge` mounts it
for browsers as a WebSocket at `/cluster` on a Node HTTP server, the page's own server for
instance. By default it:
- dials only private addresses;
- takes a browser's upgrade only from a page of the same origin;
- requires the server to be reached by a loopback name or the address it is bound to.

For a server reached by another name, list that name in `hosts` (for example `"app.example"`),
and list other page origins in `origins`. This also refuses DNS-rebinding pages.

```ts
// The page's server (Node):
import { attachClusterBridge } from "@statewalker/cellb/node";
attachClusterBridge(httpServer); // WebSockets under /cluster

// The browser (or relay: () => relayTransport(port) over a MessagePort):
await loadProject("/built/my-worker/", {
  bucket: {
    s3: { endpoint, bucket: "b", prefix: "app", ...keys },
    node: instanceId, // 32 hex digits, as workerd's
    format: "workerd",
    cluster: { key: clusterKey, bridge: "/cluster" },
  },
});
```

Tests:
- `e2e/p11o-workerd-rustfs.test.ts` runs the real workerd (the pinned `workerd` devDependency) and
  CellB on one RustFS bucket through all of it.
- `e2e/p11q-workerd-cluster-calls.test.ts` and `e2e-browser/workerd-cluster.spec.ts` make every
  runtime call every other: workerd, CellB on Node, and CellB relayed (in Chromium for the spec).
  Each chain of object-to-object stub calls, HTTP requests and errors crosses every ordered pair.
- `test/p75-workerd-peers.test.ts` and `test/p78-cluster-relay.test.ts` run CellB nodes against
  each other through the same protocol, over TCP and through the relay.
- The services' own objects are called as workerd names them, classes of the services' Workers
  (cli/project.rs): `KVNamespace` of `<script>-kv`, `QueueShard` of `<script>-queues`,
  `D1Database` of `<script>-d1`, `Schedule` of `<script>-cron`. So a KV read, a D1 query or a
  queue send reaches the object whichever runtime's node leads it, and a call naming a Worker or
  class the node does not have fails as workerd's (`Worker "<service>" not found`, `no clustered
  Durable Object class "<class>" in "<service>"`). `e2e/p11s-workerd-cluster-blobs.test.ts` runs
  them between a workerd node and a CellB node; `test/p538-service-objects-peers.test.ts` checks
  the names both ways.

## What differs from workerd

- **Behaviour.** In both formats CellB answers as `workerd serve` does: D1, R2, KV, Queues, cron
  and Workflows run workerd's own engines in this format ([KV](services/kv.md),
  [Queues](services/queues.md)), and static assets workerd's router.
  `test/p73-workerd-serve-conformance.test.ts` runs every scenario that `workerd serve` can run
  against its recording (`conformance/record-workerd-serve.ts`); the few that still differ are
  pinned in `conformance/workerd-serve-differs.ts` with their reasons, and
  [the matrix](workerd-matrix.md) lists them
  ([cellb.dev#274](https://github.com/statewalker/cellb.dev/issues/274)).
- **A new node is unknown to workerd until its next listing** of node records (once a lease round):
  until then, a workerd node fails a request for an object the new node owns.
- **Values of stub calls between runtimes** cross as V8 serialization: stubs, `RpcTarget`s,
  functions and streams inside them are refused, as between CellB nodes.
- **The `ltx` browser storage** (the LTX VFS) is celld's LTX only ([cellb.dev#271](https://github.com/statewalker/cellb.dev/issues/271)); the
  other browser buckets (`opfs`, `idb`, `s3`, `store`) take `format: "workerd"`.
- **Retry counts of a failing alarm** are kept in memory, as workerd keeps them.
- Not served on CellB's cluster port: workerd's deployments (`getEntrypoint`, `v1/deploy/`),
  queues, cron, traces and tail streams over it.

## The local data directory

On Node, `loadProject(dir, { data })` keeps a new data directory in workerd's format (as it
does one `workerd serve` left, or with `format: "workerd"`), and so as
`workerd serve --experimental <wrangler.jsonc> --data-dir <data>` (1.20261217.1) keeps it, file for
file, and each starts on the other's (statewalker/cellb.dev#274):

| Path | What |
|---|---|
| `<uniqueKey>/<id>.sqlite` | a Durable Object's database; `uniqueKey` is `<script>-<class key>`, the key from the wrangler migrations as workerd assigns it (a renamed class keeps its first name's, a deleted class's key is not reused: `Gone~1`) |
| `<uniqueKey>/<id>.<n>.sqlite`, `<uniqueKey>/<id>.facets` | a facet's database, numbered by workerd's facet tree index (magic, then `parent`, `name` entries) |
| `<uniqueKey>/metadata.sqlite` | the namespace's alarm index, `_cf_ALARM(actor_id, scheduled_time, actor_name)`, nanoseconds and the name the object was addressed by; made at start |
| `d1/D1Database/`, `kv/KVNamespace/`, `kv/blobs/`, `queues/QueueShard/` | workerd's D1, KV and Queues services' objects, laid out the same way |
| `r2/{blobs,lock,objects,tmp,uploads}` | R2's local bucket store ([R2](services/r2.md)) |
| `cache/default/<key>`, `cache/<name>/<key>` | the Cache API's entries, `<name>` and `<key>` the SHA-256 (lowercase hex) of the cache's name and of the entry's URL or `cf.cacheKey`: a line with the expiry in ms since the epoch (the time of the put plus the entry's lifetime), then the response as HTTP/1.1, its body as it was put (still content-encoded); the directory is made at start |

Databases are SQLite 3.54.1 on both (Node 22's `node:sqlite` and workerd's), page size 4096, WAL,
checkpointed and without `-wal` once closed, `auto_vacuum` 0, `user_version` 0, workerd's tables
with workerd's statement text. The same requests leave byte-identical files for Durable Objects,
facets, D1, KV and the alarm indexes (`test/p08j-workerd-serve-data-dir.test.ts`). What cannot be
the same bytes: what either side draws at random or reads from the clock (R2's blob names and
versions, queue message ids and times, alarm times taken from `Date.now()`); files written after
other histories (a database that was vacuumed, or written by another SQLite version) hold the same
rows in other pages. Cron Triggers run workerd's own cron service (its `cron.js`, vendored
unchanged): each Worker's schedule is the `Schedule` object `idFromName(<name>)` in
`cron/Schedule/` (`name`, `at`, `owed`, `fired`), its alarm in that namespace's
`metadata.sqlite`, byte for byte as workerd serve keeps it ([Cron Triggers](services/cron-triggers.md)).
Workflows' instances are objects of namespace `miniflare-workflows-<name>` in `workflows/`, a key
without the Worker's name (`p08j`, both ways). CellB 0.34 and earlier put that name first
(`<script>-miniflare-workflows-<name>/`): such instances move in at the next start, with their
alarms, and go on. On a bucket and over shards the instances keep that earlier key, so a workerd
node does not find them there.

A node of workerd's cluster (`workerdBucket`, as `workerd serve --cluster-addr`) keeps its
objects in `do/<uniqueKey>/` instead, each such directory marked with workerd's empty `.cluster`
file, its alarms in the `metadata.sqlite` there; the bucket is their truth. Where they differ:
workerd removes an object's local files when it evicts it to the bucket (a clean stop leaves
`.cluster` and `metadata.sqlite`), and keeps its own capture under `<id>.sqlite.log/`; CellB
keeps its local copy, and vouches for it in `__cellb-copies.sqlite` (one restored from the bucket
when it is not current). Neither moves a directory an earlier run without the cluster left in
`<uniqueKey>/`: the cluster does not use it.

A class deleted by a migration (`deleted_classes`) keeps its directory as it was, its objects
and its alarm rows, as workerd serve keeps it; no directory is made for a class deleted before it
stored anything (`test/p08j-workerd-serve-data-dir.test.ts`). CellB's earlier flat files of a
deleted class stay where they are, under their flat names.

Facets of a Worker Loader's class (run in the loaded Worker's isolate) are laid out as facets of
the project's own classes, the same numbers in the root's `<id>.facets`, and deleted the same way,
their facets with them; their tables are the root's format's. In a browser the isolate keeps its
facets in OPFS pools of their own, one per facet, outside the layout, and a deleted one is emptied there.

`ctx.facets.delete(name)` removes the facet's database and its facets' (deepest first, each WAL
before its database) and keeps their entries in `<id>.facets`, as workerd's `deleteFacet` does: a
facet of that name made again gets its number back, and a facet deleted before it ever ran is
numbered then.

In a browser, in workerd's format, the OPFS pool holds the same tree under the same names
(`<uniqueKey>/<id>.sqlite`, `<id>.facets`, `metadata.sqlite`, …): the pool names files by path,
and the facet tree index is written through the pool's VFS. Its databases keep a rollback journal
(`journal_mode=PERSIST`, the pool has no shared memory for WAL): the same rows and pages, the
header's journal bytes 1 where Node's say WAL. `exportCells()` and `importCells` carry the tree to
and from `exportCellFiles`/`importCellFiles` (`e2e-browser/cell-move.spec.ts`). The browser
fragment host (`joinFragmentShards({ format: "workerd" })`) lays each shard's pool out so: a
fragment's `exportData()` carries the tree, each namespace's `metadata.sqlite` with every shard's
alarm rows, and `importData()` gives each shard its objects' files and only their alarm rows
(`e2e-browser/fragment-handover.spec.ts`).

A data directory (or an OPFS pool) an earlier CellB wrote in workerd's format (`<Class>_<id>.sqlite` for each object, facets as
`<Class>_<id>_facets_<segment>.sqlite`, alarms in `__cellb_alarms.sqlite`, class keys in
`__cellb_migrations.sqlite`, the name in `_cf_METADATA` key `0x63656c6c`, R2 in `files/r2/`) is
moved on its first open (one in celld's format, CellB 0.30's default, keeps its flat files:
[Choosing one](#choosing-one)): files renamed (a file already at its new place wins), alarms and names
into each namespace's `_cf_ALARM`, the class record removed (keys are workerd's from then on).
