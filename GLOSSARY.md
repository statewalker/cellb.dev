# CellB glossary

CellB runs Workers and their Durable Objects, as Cloudflare and celld define them, in a browser and
in Node. This glossary pins down what each term means in CellB, because several of them mean
something different elsewhere. Terms shared with the rest of statewalker (host, runtime, platform,
fragment, …) are defined in one line each under
[Terms from the statewalker glossary](#terms-from-the-statewalker-glossary).

## Language

### Other runtimes and tools

**celld**:
denoland/celld, a server that ran Cloudflare Workers projects on a fleet of machines sharing one
bucket. It has been folded into workerd (celld.dev leads there). CellB still stores cells in its
format and speaks its peer protocol, so a cell can move between an existing celld fleet and CellB.
The pinned version is 0.6.3, its last.

**workerd**:
Cloudflare's open-source Workers runtime, a native binary, and CellB's reference. `workerd serve`
runs a wrangler project, alone or as a cluster sharing one bucket, as celld did. Where celld and
workerd disagree, CellB follows workerd, or pins the difference until it is aligned.

**Storage format**:
Whose layout an object's state follows: celld's (the default) or workerd's. It decides the
object's ids, the tables inside its database and, with a bucket, the bucket's layout
(`celldBucket` or `workerdBucket`), so the object reads the same in that runtime
([packages/cellb/docs/workerd-format.md](packages/cellb/docs/workerd-format.md)).
_Avoid_: storage mode, backend

**Miniflare**:
Cloudflare's local simulator for Workers, built on workerd. CellB vendors its D1 simulator (its KV simulator is vendored
too, but unused: KV runs celld's code).

**Golden**:
A recorded celld answer: the responses and console lines of one conformance scenario, run on celld
and kept in `conformance/golden/<name>.json`. A scenario judged by workerd has its golden in
`conformance/golden-workerd/`.
_Avoid_: snapshot, fixture

### Names that are not boundaries

"Dynamic Workers" is Cloudflare's product name for the Worker Loader binding, and the docs use it
as a page title; the code it runs is a loaded Worker. "CellB sandbox" is the name of the app that
runs a folder of Workers code in the browser. Neither name promises an isolation boundary: what is
isolated, and from what, is in [Security & isolation](packages/cellb/docs/security.md). The _Avoid_ notes below
apply to the terms, not to these names.

### Code and where it runs

**Worker**:
The application code a project deploys: a module whose default export handles requests and whose
other exports are Durable Object classes and entrypoints.
_Avoid_: script (except in "script name"), app

**Workers project**:
A Worker together with its wrangler configuration, assets and bindings, as celld deploys it. CellB's
docs and APIs (`loadProject`, `project.fetch`) say *project* for short; the statewalker glossary's
Project (a repository) is a different thing.
_Avoid_: site, app

**Script name**:
The `name` in a project's configuration. It is part of every object id the project derives, so a
renamed project gets a new set of cells, and the old ones stay under their old keys.

**Loaded Worker**:
Code a running Worker hands to a Worker Loader binding at run time.
_Avoid_: dynamic worker, child worker

**Isolate**:
The separate realm one loaded Worker runs in, with its own globals and its own environment; calls
to it are copied across a message boundary. Unlike on Cloudflare and celld, it is a worker thread
(Node) or a Dedicated Worker (a browser, when the host adapter gives an `isolateScript`) instead of
a V8 isolate, and the project's own Worker does not run in one.
_Avoid_: sandbox, V8 isolate

**Parent runtime instance**:
The runtime instance that created an isolate and answers the isolate's calls to its environment.
_Avoid_: host, parent runtime (for this role)

**Runtime instance**:
One running instance of a Worker on a runtime, holding its cells and answering its requests.
_Avoid_: runtime (in CellB's old sense of one running instance), engine, cell host

**Host adapter**:
The host-specific code that builds a runtime instance and gives it SQLite, files and storage: in a
Node process, or in a browser worker.
_Avoid_: host (in CellB's old sense of this code), platform, host for an object, a shard, a peer or
an isolate's parent

### Cells and objects

**Durable Object**:
The programming model: a class, its live instances and the stubs that reach them, as Cloudflare
documents it. Use it when talking about user code.
_Avoid_: actor, DO (in prose)

**Cell**:
One Durable Object's identity together with its storage: a single SQLite database that is owned,
logged and moved as a unit. Use it when talking about storage, ownership and placement.
_Avoid_: object (for the stored unit), actor, scope

**Instance**:
The live JavaScript object of a Durable Object class serving a cell; it is dropped and rebuilt while
the cell's storage stays.
_Avoid_: object (alone), cell

**Object id**:
The 64-hex-digit identity of a Durable Object, derived from its namespace and a name, or random.
_Avoid_: hex id, actor id

**Namespace key**:
The string an object id is derived from: script name and class for Durable Objects, a fleet-wide key
for KV, D1 and Queues. Changing it changes every id.

**Cell key**:
The name a cell is known by inside CellB: its class and its object id.
_Avoid_: scope, cell name

**Scope**:
celld's spelling of a cell key, used in bucket keys and in celld's internal tables. Only for celld's
formats.
_Avoid_: scope for anything else

**Facet**:
A named child database of a cell, with an instance of its own, that lives and moves with its root
cell. A facet is not a cell: it has no ownership of its own and is fenced by its root's epoch.
_Avoid_: sub-object, child cell

**Root cell**:
The cell a facet belongs to.

**RpcPromise**:
What a call on a stub returns, as on workerd: a promise that also takes further calls and property
reads (`stub.a().b()`), sent before the first call settles. It is `instanceof Promise` but not a
native promise.

**cells-http**:
CellB's HTTP wire between runtime instances: one handler (`cellsHttpHandler`) serves a runtime
instance's ingress and its internal calls, which carry `x-cellb*` control headers. Shards, isolates
and CellB peers talk over it; celld nodes are reached over celld's own tunnel.

### Placement

**Node**:
A runtime instance that is a member of a fleet, under a name recorded in the fleet bucket.
_Avoid_: node for Node.js (write "Node.js") or for the Node SQLite driver (write "node:sqlite")

**Fleet**:
The nodes (celld, workerd and CellB) that share one fleet bucket; workerd calls it a cluster.

**Fleet bucket**:
The object store a fleet keeps its cells, ownership records, node leases, wake index and R2 objects
in, in celld's or workerd's layout.
_Avoid_: bucket (alone, when an R2 bucket could be meant), store

**R2 object**:
An object of an R2 binding, kept directly in the fleet bucket. It belongs to no cell and no lease;
concurrent writes to one key are last-writer-wins.

**Peer**:
Another node, reached to serve a cell it owns.
_Avoid_: remote host, remote cell host

**Shard**:
One of a fixed number of partitions of the cells of one browser origin; a shard is held by one
worker at a time. Shards exist only inside a browser origin, never in a fleet.
_Avoid_: partition, shard for anything on a server

**Shard worker**:
The browser worker that holds a shard and runs its cells.
_Avoid_: shard host

**Router**:
The single component of a browser origin that forwards requests to the shard worker holding a cell.

### Ownership

**Owner**:
The node that may serve and write a cell: the node its ownership record names, at the record's
epoch. Ownership is per cell; a shard lock never makes a worker an owner, and when the two disagree
the ownership record wins.
_Avoid_: holder (alone), master, leader (except when naming workerd's `leader.json`)

**Ownership record**:
The record in the fleet bucket that names a cell's owner and epoch.
_Avoid_: lease (for this record), lock

**Epoch**:
The number in an ownership record, raised every time a node takes the cell; writes carry it, so
writes of an older owner are recognised and ignored.
_Avoid_: generation, version, term

**Cell lease**:
A runtime instance's hold on one cell: an epoch, and a signal that fires when the runtime instance
must stop serving the cell.
_Avoid_: lock, shard lease

**Node lease**:
A node's time-bound claim to be alive, renewed in the fleet bucket; an owner whose node lease has
expired may be replaced.
_Avoid_: heartbeat file

**Waker**:
The one node of a fleet, chosen by a lease in the fleet bucket, that fires the alarms of cells no
live node owns. A live owner fires its own cells' alarms.
_Avoid_: scheduler, alarm owner

**Shard lock**:
The browser Web Lock a worker holds while it holds a shard. It decides which worker of an origin runs
a shard; it is not ownership in the fleet sense.
_Avoid_: shard lease, ownership (for this lock)

**Owner lock**:
A Web Lock a shard worker holds only so that the router learns at once when that worker dies.

**Self-fencing**:
A node stops acknowledging writes once its node lease could have lapsed, before any other node is
allowed to take its cells.

**Hand-over**:
A cell moving from one owner to the next, the new owner continuing from the durable log.
WebSockets do not move with it: a socket stays with the node whose instance accepted it, and that
node's writes are no longer accepted once the cell has a newer epoch.
_Avoid_: migration (reserved for data or schema changes), failover

**Move**:
Chosen objects leaving one running runtime for another that shares no storage with it, as files,
in steps that can be repeated (`runtime.moves`). An object is active in one of the two at a time.
_Avoid_: hand-over for the whole of it (that is one of its steps, after which only the target may
open the objects), copy

### Durability

**Commit**:
The end of a cell's implicit transaction: all writes of one turn of the event loop, applied at
once.

**Input gate**:
What keeps new events from starting inside a cell while a storage operation is in progress.

**Output gate**:
What holds a cell's outgoing messages until the writes they depend on are durable.

**Durable**:
Stored where the cell can be restored from after its local database is lost.

**Log**:
The ordered record of a cell's commits kept outside the node, from which the cell is restored.
_Avoid_: journal, WAL (those are SQLite's)

**Generation**:
The part of a cell's log written under one epoch; it starts with a snapshot.
_Avoid_: generation for the alarm tag, a facet restart or a listing version

**Snapshot**:
A log entry that holds every page of a cell's database, so that restore can start from it.
_Avoid_: snapshot for a backup image

**Image**:
A complete copy of a cell's database at one moment.
_Avoid_: dump, snapshot

**Backup**:
An image saved periodically, outside the log; writes made after the last backup can be lost.

**RPO**:
How much acknowledged writing can be lost: none with a log, up to one backup interval with backups
alone.

**LTX**:
The log file format celld writes (LTX v3): one file per commit, holding the pages of the cell's
database it changed, with periodic snapshots. CellB writes and reads the same files.
_Avoid_: WAL, changeset (CellB's other log, `filesApiChangeLog`, writes SQLite changesets)

**FilesApi**:
The file-system interface of `@statewalker/webrun-files`, with implementations for memory, Node
and the browser (OPFS). CellB keeps a project's files, large KV values, logs and backups on one.

**OPFS**:
The Origin Private File System, a browser's per-origin file storage. CellB keeps a browser's cells
there.

**sahpool**:
SQLite WASM's `opfs-sahpool` VFS: a pool of OPFS files with synchronous access handles, one pool
per worker, which lets SQLite read and write OPFS synchronously. `sahpoolOpener` opens cells on it.
_Avoid_: pool (alone, when a connection pool could be meant)

### Alarms

**Alarm**:
A single point in time at which a cell's `alarm()` handler is due. It is part of the cell's storage
and moves with the cell.

**Alarm tag**:
The random value an alarm gets each time it is set, so a running handler can tell whether it changed
the alarm itself.
_Avoid_: generation

**Wake index**:
The listing in the fleet bucket of the alarms of cells, readable without opening any cell.

**Wake entry**:
One alarm published in the wake index; it is only a hint, the cell's stored alarm decides.

### Life of an instance

**Hibernation**:
An idle cell losing its instance while its storage and its hibernatable WebSockets stay. Unlike on
Cloudflare, a cell without WebSockets hibernates too. After a longer idle time a hibernated cell may
also close its database, keeping its cell lease. Callers do not see it.
_Avoid_: sleep, eviction

**Eviction**:
A runtime instance letting go of a cell: its instance, its open database and its cell lease.
Callers do not see it, unless another node owns the cell when it is next called.
_Avoid_: hibernation, unload

**Broken**:
The state of an instance whose commit, construction or cell lease failed: its callers receive a
"reset" error, and the next call builds a new instance. Hibernated, evicted and broken are three
distinct states, and only this one is visible to callers.
_Avoid_: crashed, dead

## Terms from the statewalker glossary

CellB uses these terms as the statewalker glossary defines them. CellB is a runtime in that sense,
and Node and a browser are hosts it runs on.

- **Host**: a place where server halves run: the browser (CellB), a server (celld or workerd), or
  the cloud (Cloudflare Workers).
- **Runtime**: the software that runs Workers and Durable Objects: CellB, celld, workerd or
  wrangler, Cloudflare. The platform runs on a runtime; a host is where one runs.
- **Platform**: the core and the shell that load, run and manage fragments.
- **Fragment**: the unit of extension and of distribution of the platform: a manifest plus a server
  half, a client half or an agent half, installed and removed as a whole.
- **Server half**: the part of a fragment that runs as Workers and Durable Objects, declared as a
  `wrangler.jsonc` project.
- **Fragment host**: the multi-project runtime on a CellB host that loads the server halves of all
  enabled fragments side by side and wires them together.
- **Fragment DO**: the one Durable Object that anchors a fragment's server half, named after the
  fragment.
- **Home**: the one host that serves a fragment's server half and keeps its data for a user.
- **Route table**: the user's mapping from fragments to their homes; fragments not listed are at
  home on the local host.
- **Sandbox**: an execution environment isolated from system code and fragments, reaching the
  system only through a broker.

See also the
[statewalker glossary](https://github.com/statewalker/statewalker-root/blob/main/GLOSSARY.md).
