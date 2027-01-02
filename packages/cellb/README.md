# @statewalker/cellb

CellB is a Durable Objects runtime written in TypeScript that runs the same Workers code in a
browser and in Node. A Worker module and its Durable Object classes, unmodified, get synchronous
SQLite storage, input and output gates, stubs with `fetch` and RPC, alarms, WebSockets, Worker
Loaders and facets. In a browser the cells live in SQLite on OPFS inside Dedicated Workers and are
reached through a ServiceWorker; in Node they live in `node:sqlite`. Cells are stored exactly as
`workerd serve` stores them (or, for data already kept so, as celld 0.6.3 did: a deprecated
format), so one cell can move between CellB in a browser, CellB in Node and workerd nodes through
one bucket.

## Why it exists

Workers and Durable Objects normally need a server: Cloudflare or workerd (which Miniflare wraps,
and which now also does what celld did), all native binaries. That leaves out a browser tab, which can hold durable state in OPFS
but cannot run a binary, accept a socket, or start a server. CellB is the runtime written for that
constraint: pure TypeScript, synchronous SQLite through WebAssembly, HTTP through a ServiceWorker,
WebSockets over MessagePorts. The same core runs in Node, so a project behaves the same on both.

workerd is the reference, not an afterthought
([ADR](docs/adr/2026-12-04-workerd-is-the-reference.md)). CellB replays the answers of the real
`workerd serve`, stores cells in its format, speaks its cluster protocol and exports traces and logs
as it does ([docs/telemetry.md](docs/telemetry.md)), so a cluster can mix workerd nodes, CellB nodes
and browsers. celld has been folded into workerd (celld.dev leads there) and is deprecated: CellB
keeps new data in workerd's format, still reads and writes celld 0.6.3's where it finds it (a
celld fleet's bucket, data an older CellB kept in it) and speaks celld's peer protocol, so existing
celld fleets keep working.

## How to use it

```sh
npm install @statewalker/cellb
npm install esbuild   # for loadProject and cellb build on Node (an optional peer dependency)
```

The package has ten entry points: the root for every host, one each for Node and browsers, and
seven more for pages, bundling, hosting, containers and telemetry. Published, it is JavaScript with
type declarations. In a browser app, a bundler must handle
`new Worker(new URL("…", import.meta.url))`, which Vite does: the LTX store worker is started that
way.

- **`@statewalker/cellb`**: the runtime and what every host uses.
  - The runtime: `createCellRuntime`, `createProjectRuntime` with `loadProjectBindings`,
    `DurableObject` and `WorkerEntrypoint`, the ports and `CellStorage`.
  - Storage: `celldBucket` and `workerdBucket`, the object stores (`s3ObjectStore`,
    `memoryObjectStore`, `filesApiObjectStore`), `filesApiLtxLog`, `filesApiChangeLog`,
    `filesApiBackup`, `wasmMemoryOpener` (in-memory SQLite WASM).
  - The rest: links over ports, `CellRouter`, `createShardWorker`, the WebSocket classes (and
    `withUpgrade`, for an upgrade request a browser can make), and the errors embedders catch.
- **`@statewalker/cellb/node`**: running projects in Node.
  - `loadProject` and `buildProject` (the `cellb build` command), `loadNodeProject`,
    `nodeSqliteOpener`, `sqliteObjectStore` (celld dev's local bucket), `applyNodeD1Migrations`.
  - `createFragmentHost` (many projects side by side, reached through an ingress Worker) and
    `startProjectShards` (a project over worker threads).
  - workerd's cluster protocol (`startWorkerdClusterPort`, `workerdPeers`, and the relay for
    browsers: `attachClusterBridge`, `serveClusterRelay`), celld's peer protocol
    (`startCelldPeerServer`, `celldPeers`), and `startFleetNode` (the `cellb serve` command: a node
    of a celld fleet or a workerd cluster).
- **`@statewalker/cellb/browser`**: running projects in a browser worker.
  - `loadProject` (a `cellb build` folder by URL, or sources with a compiler),
    `browserProjectRuntime`, `sahpoolOpener`, `idbObjectStore`, `serviceWorkerConnector`.
  - Shards in workers and tabs: `startProjectShards`, `joinProjectShards`, `serveProjectShard`,
    `joinFragmentShards` and `serveFragmentShard` (the fragment host's pool), and
    `installProjectRouter` (the ServiceWorker side).
- **`@statewalker/cellb/tabs`**: what a page and its ServiceWorker import for a project shared by
  the tabs, without the shard runtime: `joinProjectShards`, `installProjectRouter`, `shardOwner`
  and `joinFragmentShards`.
- **`@statewalker/cellb/site`**: `createProjectSite`, a project's sources compiled in the browser
  and served by an in-browser HTTP server (`browserProjectRuntime({ site })`); `siteCompiler` for
  `loadProject`; `siteHostOverPort` and `hostSitesForWorker` to host a worker's site from its page.
  Needs the optional peer dependencies `@statewalker/webrun-modules`,
  `@statewalker/webrun-site-builder` and `@statewalker/webrun-site-host`.
- **`@statewalker/cellb/bundle`**: `bundleCompiler`, a project's sources bundled in the browser for
  `loadProject` with webrun-bundler on esbuild-wasm. Needs the optional peer dependency
  `@statewalker/webrun-bundler`; the caller passes esbuild-wasm, initialized.
- **`@statewalker/cellb/host-modules`**: for bundlers other than CellB's own (webrun-bundler in a
  browser, say), the sources of `cloudflare:workers`, `node:*` and the Workers globals as CellB's
  realms provide them (`cellbHostModule`, `CELLS_GLOBALS_MODULE`).
- **`@statewalker/cellb/isolate-worker`**: the Dedicated Worker that runs a Worker Loader's Worker
  in a realm of its own (`isolateScript`).
- **`@statewalker/cellb/container`**: Cloudflare's container API over an engine: `createContainer`
  (`ctx.container`), the `ContainerEngine`, `ContainerHandle` and `ContainerSpec` types an engine
  implements, and `DEFAULT_INACTIVITY_MS`. The engines (Wasmer, Lifo) are in
  `@statewalker/cellb-containers`, which is not on npm yet (it lives in the repository's
  `packages/containers`).
- **`@statewalker/cellb/telemetry`**: workerd's telemetry, OTLP traces and logs
  ([docs/telemetry.md](docs/telemetry.md)): `createTelemetry`, `telemetryFromEnvironment`.

Node 22.13 or later is needed for `node:sqlite`. `loadNodeProject` bundles a project with
`esbuild`, which the embedder must install.

**Speed on Node:**
- **Run Node 22 with `--experimental-async-context-frame`,** the default from Node 24. Without
  it, AsyncLocalStorage runs on `async_hooks`, and Durable Object calls cost about three times the
  CPU. `cellb serve` adds the flag itself. Otherwise CellB warns once; `CELLB_ASYNC_HOOKS_OK=1`
  silences the warning.
- **`nodeSqliteOpener(dir)` keeps each cell in WAL with one sync per commit,** as workerd does.
  `{ durability: "normal" }` syncs at checkpoints only: a process crash loses nothing, and a power
  loss may lose the last commits. That allows about five times the writes. Measurements are in
  `bench/README.md`.

A runtime instance is a `(Request) ⇒ Response` handler: mount `runtime.fetch` on `node:http`, a
ServiceWorker or a test, and call `runtime.close()` when done. `close()` aborts the signal of the
requests in flight (the Worker's and its objects', as when a client goes away on Cloudflare: a long
poll or an SSE stream ends), gives events still running and `waitUntil` work `closeGraceMs` (2 s) to
finish, takes final backups, closes every database, then closes the storage. After that, the
runtime instance answers requests with 503, and an object's code still running fails with
`ObjectClosedError` when it uses its storage or another object.

## Examples

### One project loader for Node and browsers

`loadProject(source, options)` has the same name and options in both entry points:

```ts
// Node: a folder with wrangler.json(c), its `main` bundled with esbuild
import { loadProject } from "@statewalker/cellb/node";
const project = await loadProject("./counter", { data: "./data" });

// Browser, in a Dedicated Worker: the URL of a folder written by `cellb build`
import { loadProject } from "@statewalker/cellb/browser";
const project = await loadProject("/apps/counter/", { data: "counter" });

// Both
const res = await project.fetch(new Request("http://localhost/increment?name=alpha"));
project.unsupported; // configuration cellb does not run
project.warnings; // what cellb runs differently from workerd (flags the date leaves off)
await project.close();
```

A browser loads a project built ahead of time, on Node:

```sh
npx cellb build ./counter --out public/apps/counter
```

The folder holds `wrangler.json`, `worker.js` (`main` bundled for browsers, with nodejs_compat
when the flags ask for it), `assets/` (the files of `assets.directory`) and `cellb.json`, the
manifest that lists the assets, since a static host cannot list a folder, with each one's
modification time in the sources: an asset's ETag is the one `workerd serve` gives on the sources,
wherever the folder is served from. Any static host serves it; Node loads it too.

- `source`: Node takes a folder (built or not), a `file:` or `http(s):` URL of a built folder, or
  a FilesApi holding either; a browser takes the URL of a built folder or a FilesApi holding one,
  or, with `compile`, a FilesApi holding the sources.
- `compile` (browser): how a source folder becomes code, below. Without it, a browser loads only
  `cellb build` folders.
- `data`: where cells keep their data. On Node, a directory (SQLite files, and the project's files
  under `<data>/files`); without it, memory. In a browser, an OPFS name: the SQLite pool `<data>`
  and the files directory `<data>-files` (default: the project's `name`).
- `bucket`: a fleet bucket, as `loadNodeProject`'s `storage` (a `CellStorage`) and
  `browserProjectRuntime`'s `bucket` (a `BrowserBucket`).
- `format`: the objects' storage format, `"workerd"` or `"celld"` (deprecated). Default: the one
  the data or the bucket already holds, else `CELLB_STORAGE_FORMAT` (Node), else workerd's. Data
  found in celld's format (CellB 0.30's default) keeps it, with one warning per storage, until it
  can be converted; `format: "celld"` keeps it without the warning
  ([docs/workerd-format.md](docs/workerd-format.md#choosing-one)).
- `network`: the addresses the Worker's own `fetch()`, `connect()` and `WebSocket` may reach.
  Public ones only by default, as `workerd serve`: a project that calls a server on 127.0.0.1 or
  the LAN needs `network: PRIVATE_NETWORK` (`{ allow: ["public", "private"] }`, workerd's
  `network = (allow = ["public", "private"])`). Bindings are not filtered.
- `prepared` (Node, a source folder on disk): a folder that keeps the project's bundle between
  loads. esbuild takes longer over a large Worker than all the rest of its start (30 s of 35 for
  one of 62 MB). The bundle there is taken while the configuration, the modules, the package.json,
  tsconfig.json and lock files above `main`, and CellB are the same, else made again. `prepareProject("./counter", { prepared })` makes it ahead, in a container
  image's build, say. One folder per project, which nobody else may write to: its code runs.
- `ai`: the Workers AI endpoint. `sqlite3` (browser): a SQLite WASM module, if the caller has one
  (default: `@sqlite.org/sqlite-wasm`). `isolateScript` (browser): where Worker Loader code runs,
  the package's own isolate worker by default, `false` for this realm.

`loadNodeProject` and `browserProjectRuntime`, below, stay as the lower-level calls.

### Sources in a browser: `compile`

A browser compiles a project's sources (`wrangler.jsonc` and `main` at the root of a FilesApi,
`package.json`, assets) when `loadProject` is given a compiler. The compilers come from their own
entry points, so a plain `loadProject` ships neither:

```ts
// One ES module, bundled by webrun-bundler on esbuild-wasm. npm packages come from the project's
// node_modules, else the npm registry, at package.json's ranges.
import * as esbuild from "esbuild-wasm";
import { bundleCompiler } from "@statewalker/cellb/bundle";
await esbuild.initialize({ wasmURL });
const project = await loadProject(files, { data: "app", compile: bundleCompiler({ esbuild }) });

// Modules compiled one by one by webrun-modules, served from the page's ServiceWorker (a change
// recompiles one module). A Dedicated Worker cannot register a ServiceWorker: its page hosts the
// site, with hostSitesForWorker(worker).
import { siteCompiler, siteHostOverPort } from "@statewalker/cellb/site";
const project = await loadProject(files, {
  data: "app",
  compile: siteCompiler({ host: siteHostOverPort(self) }),
});
```

Both lower `await` for nodejs_compat as `cellb build` does (AsyncLocalStorage follows
continuations), and take `cloudflare:workers`, the Workers globals and `node:*` from the runtime.
A source folder loads from a FilesApi only: a static host cannot list it.

### A Worker and a Durable Object in Node

```ts
import { createCellRuntime, DurableObject } from "@statewalker/cellb";
import { nodeSqliteOpener } from "@statewalker/cellb/node";

class Counter extends DurableObject {
  increment(): number {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS c (id INTEGER PRIMARY KEY, n INTEGER)");
    sql.exec("INSERT INTO c (id, n) VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET n = n + 1");
    return sql.exec<{ n: number }>("SELECT n FROM c WHERE id = 1").one().n;
  }
}

const runtime = createCellRuntime({
  worker: {
    Counter,
    default: {
      fetch: async (req: Request, env: any) =>
        Response.json({ n: await env.COUNTER.getByName(new URL(req.url).pathname).increment() }),
    },
  },
  durableObjects: { COUNTER: { className: "Counter" } },
  openSql: nodeSqliteOpener("./data"), // a file per cell in an existing directory; () = in memory
});
const res = await runtime.fetch(new Request("http://local/counter/a")); // {"n":1}
await runtime.close();
```

### Many projects side by side: the fragment host

`createFragmentHost` (Node) holds the server halves of a fragment platform's fragments. Each one is a wrangler project loaded
from its sources into a namespace of its own, so two projects may use the same Worker name, class
and binding names without sharing a cell or any binding's data. Projects come and go while the
host runs.

**Routing is the client's code, as on workerd**
([cellb.dev#447](https://github.com/statewalker/cellb.dev/issues/447)). The host routes no URL
path. Every request to `host.fetch` goes to its **ingress** fragment's Worker, with the URL
unchanged, as a workerd socket names a service. That Worker reaches the other fragments through
service bindings (`services: [{ binding, service: "<fragment id>" }]`) and their objects through
`getByName`. So the same Workers answer alike on CellB (Node, Bun, browser) and on workerd: the
tests run one set of fixtures on all four (`test/fixtures/ingress`). A fragment needs no Durable
Object.

```ts
import { createFragmentHost } from "@statewalker/cellb/node";

const host = createFragmentHost({ data: "./data", ingress: "org.example.front" }); // each fragment under ./data/fragments/<id>/
await host.add("org.example.front", "./front"); // the client's router, a Worker
const notes = await host.add("org.example.notes", "./fragments/notes/server");
notes.unsupported; // this project's unsupported configuration only
const res = await host.fetch(new Request("http://local/notes/list")); // to the front Worker, URL unchanged
await host.remove("org.example.notes"); // stops its objects; its data is kept
// await host.remove("org.example.notes", { withData: true }); // …and deletes <data>/fragments/<id>/
```

```js
// ./front/worker.js, with services: [{ binding: "NOTES", service: "org.example.notes" }]
export default {
  fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/notes/")) return env.NOTES.fetch(request);
    return new Response("not found", { status: 404 });
  },
};
```

Without an ingress, or while it is not on the host, a request answers 404; while it is disabled,
503. An app runtime per workspace (`/runtimes/<user>/<name>/…` in the platform's model) is the
same: the ingress reads the name and calls `env.APP_RUNTIME.getByName("<user>/<name>")`
(`test/fixtures/ingress/kernel`).

A single-project host's data at the top of `data` is never touched by the fragment host. Built
folders (`cellb build`) are refused: their bundle reads the process's globals, so only one runs per
process. Add a fragment's source folder instead. Fragment ids are lowercase path segments
(`org.example.notes`).

**Moving a fragment's data to another host**: a disabled fragment's
data comes out as files (`[path, bytes]`, every file of `<data>/fragments/<id>/`), and goes into
another host before the fragment is added there. A hand-over marks the source, so it cannot run
(and write) again until it is reactivated (the Move rolled back) or removed with its data:

```ts
await source.disable("org.example.notes");
const files = await source.exportData("org.example.notes", { handOver: { at: new Date().toISOString(), to: "b" } });
await target.importData("org.example.notes", files); // refuses data already there, unless { overwrite: true }
await target.add("org.example.notes", "./fragments/notes/server"); // the same objects, with their data
await source.enable("org.example.notes"); // throws: handed over to b
await source.reactivate("org.example.notes"); // rollback: enabled again with the data it kept
// or: await source.remove("org.example.notes", { withData: true });
```

A move copies, it never transforms: both hosts must run the same project version. Outside a
fragment host, `exportCellFiles(dir, { handOver })`, `importCellFiles(dir, files, { overwrite })`
and `reactivateCellFiles(dir)` do the same with a `loadProject(dir, { data })` directory, and
`loadProject` refuses a directory that was handed over. The cells' file names are the browser's:
`exportCells()` of a browser project imports on Node as it is, and Node's `*.sqlite` files load in
a browser with `loadProject(url, { importCells: { files } })`.

**Moving chosen objects between two running hosts**, Node or a browser tab: `runtime.moves` takes a
set of Durable Objects and Workflow instances out of a runtime and adds it to another, while both
go on serving their other objects. An object moves with its facets, its alarm and its history, and
is active in one place at a time:

```ts
const objects = [
  { binding: "NOTES", name: "alice" },
  { workflow: "export", instance: "job-1" },
];
const moved = await source.runtime.moves.stop("move-1", objects, { from: "tab", to: "server" });
await target.runtime.moves.receive(moved); // plain data, checked and stored; still closed
await source.runtime.moves.handOver("move-1"); // from here only the target may open them
await target.runtime.moves.open("move-1"); // active: due alarms fire with no call
```

- `stop` waits for the objects' calls and `waitUntil()` work (`graceMs`, 2 s by default), then
  refuses calls to them with `ObjectMovedError` and cuts what still runs. A Workflow step that runs
  at that moment runs again on the target, as after a crash: `pause()` the instance first to let
  its step finish. The clients of the objects' hibernatable WebSockets see them close (1012).
- Each step is stored (`__cellb_moves.sqlite`), so after a lost answer or a restart it is called
  again with the same id. Before `handOver`, `cancel(id)` on both sides undoes the move.
  An `open` that failed in the middle is called again until it succeeds.
- The source keeps its copy, closed, until the objects come back or `deleteCopy(id)`. If the target
  is lost, `takeBack(id)` makes the copy active again.
- A runtime refuses an object it already has. It takes back one it handed over only if the object
  went on from that copy, so work done elsewhere after a `takeBack` never replaces the newer data.
- Both hosts run the same project (name and classes), keep their objects in workerd's format in a
  data directory of their own (`data`; in a browser, an OPFS pool), and share no bucket. KV, R2 and
  queues do not move with the objects.
- The project runs in one worker (`loadProject`, `browserProjectRuntime`): a runtime whose objects
  are spread over shards refuses to move them.
- In a browser, a facet of a loaded Worker with a Dedicated Worker of its own keeps its data there,
  and cannot move yet (statewalker/cellb.dev#710). `stop` refuses its object, and any object while
  an OPFS pool of loaded code is there whose owner is not known (made by CellB 0.33 or earlier):
  the error names the pool, and says whether to run that code once or to remove the pool. The
  other way, an object whose facets run loaded code moves from Node to a tab only if the tab's
  host has `isolateScript: false`: else the facet fails to start, with its data kept.

**In a browser**, the fragment host is one pool of shard workers shared by the origin's tabs, each
worker holding every fragment, each fragment in OPFS pools of its own. The pool is a project of
the ServiceWorker's router (`installProjectRouter`) under the `name` the pages give it: the router
sends `<basePath><name>/…` to it (or every path, as the router's root project). The shard that
takes a request hands it to the ingress Worker with its URL unchanged, and a stub's call reaches
the object in the shard that owns it, as any call between shards. The shards hold one fragment set for the origin: the fragments every open tab has enabled.
The tabs tell each other theirs over a BroadcastChannel, so `add` in one tab returns once every
open tab's shards have the fragment, and a tab that opens learns the set before it starts a shard.
A fragment leaves the shards when no open tab has it any more:

```ts
// ServiceWorker
installProjectRouter(self, { basePath: "/" });
// shard worker
serveFragmentShard({ sqlite3 });
// each page (a fragment one tab adds is loaded in the shards every tab runs)
const pool = await joinFragmentShards({ name: "app", ingress: "org.example.front", shards: 2, spawn, serviceWorker });
await pool.add("org.example.front", { config: frontConfig, code: { bundle: frontBundle } });
const { unsupported } = await pool.add("org.example.notes", { config, code: { bundle } });
await fetch("/app/notes/list"); // the front Worker sees /app/notes/list
await pool.remove("org.example.notes"); // its data is kept ({ withData: true } deletes its pools in every tab's shards)
```

**Disabled fragments**. `host.disable(id)` stops a fragment and keeps it known: bindings to it are
unavailable (`ServiceUnavailableError`, which the ingress turns into an answer) without waking its
objects, until `host.enable(id)` loads it again from the source it was added with (its data is
kept; `state(id)` tells which). In a browser, the tabs tell the ServiceWorker their fragment table
(`joinFragmentShards`' `add`, `remove`, `disable`, `enable`, its `name` and `ingress`), and the
router answers 404 or 503 for the pool's ingress itself, without waking a shard. Once
`disable(id)` resolves, the fragment is gone from every shard
([cellb.dev#362](https://github.com/statewalker/cellb.dev/issues/362)): the shards let it go only after the router acknowledged the table
(`disable` fails after 15 s without one, and the fragment keeps running), and a restarted router
with no table yet waits for the tabs' tables (503 after 10 s) instead of dispatching.

**Service bindings between fragments**. A project's `services: [{ binding, service,
entrypoint?, props? }]` naming another fragment of the host (by its id) is a working binding,
`fetch` (WebSocket upgrades included) and JS RPC, on Node and in a browser. A call runs in the
caller's runtime, as a workerd service binding runs its target in the caller's process (every
browser shard holds every fragment). A fragment on another host is reached by the route table the
host is given: HTTP to that host's link endpoint, a URL the embedder chose, with the fragment
named in a header. A gateway's URL (HTTPeers', say) is a route like any other:

```ts
const a = createFragmentHost({
  routes: { "org.example.search": { host: "url:https://gateway.example/peers/peer-b/link" } }, // unlisted fragments are local
  remote: { fetch: meshFetch },
});
// on peer-b, behind its authenticated link, at whatever path: entrypoint calls only
const b = createFragmentHost();
serveAuthenticatedLink((request) => b.serveLink(request));
```

In one runtime, a call carries what it carries on workerd: functions, `RpcTarget`s, stubs and
class handles by reference, Requests, Responses and streams. An object can store another
fragment's `ctx.exports.X({ props })` stub, class handle or persistent stub: read back, after a restart too, it reaches the fragment it came from, by its id. Over a
link to another host only structured-cloneable values cross, and at most one `ReadableStream` per
call and per answer: anything else fails with a `DataCloneError` naming the call
(`services[API] → "org.example.search" Api.find(): the arguments[0].cb is a function; …`). Keep to
those values where a fragment may move to another host. Projects loaded one by one with
`loadProject` do the same with its `services` and `serviceName` options. A binding is resolved at each call:
it works once its target is added, and a call while the target or the caller is not active
(removed, never added, or a host that cannot be reached) fails at once with
`ServiceUnavailableError`. `host.fetch` never runs entrypoint calls; `serveLink` does, so mount it
only where the peer is authenticated. `durable_objects.bindings[].script_name` stays unsupported:
a fragment reaches another's objects through its entrypoint.

With `nodejs_compat`, each project reads its own text vars from `process.env`: its bundle's global
`process` and `node:process` are the real process but for `env`, and the host's own `process.env`
is left alone (`loadProject`'s `processEnv: "own"`). CommonJS code that `require()`s `process` gets
the same one. Code that reads `globalThis.process` explicitly still sees the real process.

### A wrangler project over several worker threads

```ts
import { startProjectShards } from "@statewalker/cellb/node";
import { NodeFilesApi } from "@statewalker/webrun-files-node";

const app = await startProjectShards({
  shards: 4, // worker threads; each owns the cells shardOf(id, 4) gives it
  dir: "./counter", // wrangler.jsonc and its `main`, as loadNodeProject takes
  data: "./data", // thread i keeps its files in ./data/s<i>; memory without it
  files: new NodeFilesApi({ rootDir: "./backup" }), // optional: the cells' LTX log, their lasting copy
});
const res = await app.fetch(new Request("http://local/?name=a")); // round robin over the threads
await app.close();
```

A Durable Object call from any thread runs in the owner's, over a port between every two threads.
With `files`, the cells belong to that FilesApi (a folder, S3, memory): each run restores them
from it into temporary files, so a later run with another number of threads opens each cell where
the last run left it. Without `files`, the cells live in `data`, and that directory keeps the
thread count it was made with: a run with another count is refused rather than opening some cells
empty. Each thread's alarm index is its own: with `files` it is in memory, so an alarm set before a
restart fires once its object is used again.

### A node of a workerd cluster

`workerd serve --cluster-addr` runs a wrangler project's Durable Objects on several machines that
share one bucket. `cellb serve --format workerd` joins such a cluster as one more node, with
workerd's variables: the cluster key and bucket, the S3 endpoint and credentials, and workerd's
telemetry settings ([docs/telemetry.md](docs/telemetry.md)):

```sh
export WORKERD_CLUSTER_KEY=… WORKERD_CLUSTER_BUCKET=s3://cells/app
export AWS_ENDPOINT_URL=… AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=…
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318   # optional, or WORKERD_OTEL=1
npx cellb serve ./counter --format workerd --internal-listen 10.0.0.2:7000
```

Objects move between `workerd serve` and CellB nodes, and calls reach whichever node owns the
object ([docs/workerd-format.md](docs/workerd-format.md)). Without `--format` a node takes its
bucket's: workerd's for a cluster's bucket or a new one, celld's (deprecated) for a celld fleet's.

### A wrangler project on the bucket of a celld fleet

celld's storage format is deprecated; CellB keeps it for celld fleets that still run.

```ts
import { celldBucket } from "@statewalker/cellb";
import { loadNodeProject, nodeSqliteOpener, sqliteObjectStore } from "@statewalker/cellb/node";
import { MemFilesApi } from "@statewalker/webrun-files-mem";

const dir = "./counter"; // wrangler.jsonc and its `main`
const { runtime, unsupported } = await loadNodeProject(dir, {
  // Every cell starts empty and is restored from the bucket on first use. pageCapture logs each
  // commit's pages from the WAL (O(changed pages)) instead of imaging the whole database per
  // commit; without a directory, cells live in temporary files removed when they close.
  openSql: nodeSqliteOpener(undefined, { pageCapture: true }),
  files: new MemFilesApi(), // blob store for large KV values
  storage: celldBucket(sqliteObjectStore(`${dir}/.celld/dev/objects.sqlite3`), { node: "cellb-1" }),
});
console.log(unsupported); // configuration entries cellb does not support, e.g. []
await runtime.fetch(new Request("http://localhost/increment?name=a"));
await runtime.close(); // releases the cells, so celld can take them at once
```

`sqliteObjectStore` is the bucket `celld dev` keeps in that file. A fleet on S3 uses
`s3ObjectStore({ endpoint, bucket, prefix, region, accessKeyId, secretAccessKey })` instead.

To run a project as a node of a celld fleet, next to celld nodes, use `cellb serve`, which takes
celld's node flags; requests for any cell, at any node, reach the cell's owner
([A mixed fleet](docs/celld-compatibility.md#a-mixed-fleet-cellb-as-a-celld-peer-node)). On the
bucket of a running fleet the node takes celld's format from it, with a deprecation warning;
`--format celld` names it, which a new fleet's bucket needs:

```sh
AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… npx cellb serve ./counter --format celld \
  --bucket s3://cells/fleet-a --endpoint http://127.0.0.1:9200 --listen 127.0.0.1:8080
```

Worker code reaches public addresses only, as on `workerd serve`; `--allow-private-network` lets it
reach loopback and LAN addresses too (the bucket, the peers and the bindings are not filtered).

A project moving from Cloudflare runs the same way with `--migrate-from <its workers.dev URL>`
(and `WORKER_MIGRATOR_TOKEN`): each named Durable Object copies itself, the first time a node opens
it, from the Worker wrapped with `@rivet-dev/durable-object-migrator`, and `cellb migrate backfill`
copies the rest ([docs/migrate-from-cloudflare.md](docs/migrate-from-cloudflare.md)).

A project with a Workers AI binding (`"ai": { "binding": "AI" }`) needs an OpenAI-compatible
endpoint behind it (llama.cpp, Ollama, a hosted API); without one, `ai` is in `unsupported`:

```ts
const { runtime } = await loadNodeProject(dir, {
  openSql: nodeSqliteOpener(),
  files: new MemFilesApi(),
  ai: {
    baseUrl: "http://127.0.0.1:8080/v1",
    apiKey: process.env.LLM_KEY, // optional
    models: { "@cf/meta/llama-3.3-70b-instruct-fp8-fast": "llama3", "*": "llama3" },
  },
});
```

`env.AI.run(model, inputs, options)` then answers text generation (`{ prompt }` or
`{ messages, tools?, stream? }`, in Workers AI's `{ response, tool_calls, usage }` shape or its
`data: {"response": …}` stream), the endpoint's own response with `returnRawResponse` (Flue's
`cloudflare` provider reads it), and embeddings (`{ text }`); other model kinds throw an `AiError`.
`browserProjectRuntime`, `startProjectShards` and `joinProjectShards` take the same `ai`.

### A wrangler project in a browser worker

```ts
// in a Dedicated Worker
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { browserProjectRuntime } from "@statewalker/cellb/browser";

const host = await browserProjectRuntime({
  config, // the parsed wrangler.jsonc
  code: { bundle }, // `main` bundled for browsers (or { site } for the in-browser HTTP server)
  sqlite3: await sqlite3InitModule(),
  pool: "my-app", // the OPFS SQLite pool; one per worker
  filesDir: "my-app-files",
});
const res = await host.runtime.fetch(new Request("http://browser/"));
await host.close();
```

Where the cells live is the `pool` (an opfs-sahpool SQLite pool, one per worker) unless `bucket`
says otherwise: `bucket: { idb, node }` keeps them in memory with page logs in IndexedDB, and
`bucket: { ltx, node }` keeps each one as LTX files in an OPFS directory, read page by page through
a SQLite VFS (cross-origin isolation needed). [docs/browser-host.md](docs/browser-host.md)
compares them.

To run each Worker-Loader Worker in a Dedicated Worker of its own, pass the shipped isolate worker:
with Vite, `import isolateWorker from "@statewalker/cellb/isolate-worker?worker&url"` and
`isolateScript: new URL(isolateWorker, import.meta.url)`.

[docs/browser-host.md](docs/browser-host.md) shows how requests reach this worker through a
ServiceWorker, how to shard an origin, and how to put the cells on an S3 bucket shared with celld.

### A runtime instance behind a MessagePort

```ts
import { connectRuntime, serveRuntime } from "@statewalker/cellb";

const { port1, port2 } = new MessageChannel();
await serveRuntime(port1, runtime); // in the worker that owns the cells
const remote = await connectRuntime(port2); // in the page, or another thread
const res = await remote.fetch(new Request("http://local/counter/a")); // bodies stream
```

## Internals

### One core, and ports for what differs per host

`src/core` knows nothing about its host. It depends on the ports in `src/ports.ts`: a
synchronous SQLite driver per cell, a `CellStorage` bundle (durability, backup, ownership, R2
objects), a `Lease`, a `Clock`. The SQL port is synchronous because `ctx.storage.sql.exec()` is
synchronous in Workers, and both drivers are synchronous underneath (`node:sqlite`, and SQLite WASM
in a Dedicated Worker). [docs/architecture.md](docs/architecture.md) has the request path and the
layers.

### Where everything is

```
src/core            runtime, stubs, ids, gates, SQL and KV storage, alarms, celld's internal schema
src/ports.ts        the port interfaces and CellStorage
src/adapters        node:sqlite and SQLite WASM drivers, the WASM page hook, the LTX VFS, FilesApi logs and backups
src/bucket          object stores (S3, SQLite, memory, FilesApi), the LTX writer, celldBucket
src/ltx             the LTX v3 codec (LZ4, CRC-64, xxHash32), page reads and compaction over a FilesApi,
                    the LTX store worker and its OPFS files (bucket: { ltx })
src/v8              V8 serialization in TypeScript
src/transport       the HTTP surface of a runtime instance, and links over ports
src/router          CellRouter and the shard worker (browser origins)
src/ws              WebSocket client, WebSocketPair and 101 Response over MessagePorts
src/project         wrangler projects for Node and browsers, the in-browser site, Workers globals
src/bindings        assets, cache, cron, D1 migrations, HTMLRewriter, KV, Queues, R2, Workflows, Worker Loader
src/isolate         loaded Workers in a realm of their own (worker threads, Dedicated Workers)
src/peer            celld's peer protocol, server and client (Node)
src/migrate         migration from Cloudflare: the cell seed over @rivet-dev/durable-object-migrator
src/node-compat     node:* modules for nodejs_compat in browsers
src/miniflare-compat  shims for Miniflare's vendored D1 simulator
vendor/             workerd's KV, Queues and Workflows services; Miniflare's D1; html-rewriter-wasm
conformance/        celld examples, our projects, workerd's tests, recorded goldens
test/               unit tests (vitest, Node)
e2e/                tests against a real celld and RustFS (vitest; skipped without CELLD_BIN)
e2e-browser/        Playwright specs; pages/ holds the demo pages, the host app, ServiceWorker and
                    shard workers they drive, and labs/ (storage internals, measured; cross-origin isolated); probes/
                    the exploratory browser probes (ServiceWorker idling, the ltx and sqlite labs)
scripts/            vendoring, the interop environment, mutation harnesses
probes/             Node hypothesis probes (SQLite locks, webrun-modules globals)
docs/               topic pages
```

### Decisions a reader would otherwise undo

- **Storage is a runtime's own format**, workerd's (`workerdBucket`) or celld 0.6.3's
  (`celldBucket`): ids, internal tables, V8-serialized values, logs. Cells move between CellB and
  that runtime without conversion ([docs/workerd-format.md](docs/workerd-format.md),
  [docs/celld-compatibility.md](docs/celld-compatibility.md)).
- **New data is kept in workerd's format.** celld's is deprecated: data found in it (a celld
  fleet's bucket, a directory or OPFS pool CellB 0.30 wrote by default) keeps it, with a warning,
  until objects made by `newUniqueId()` there can be converted
  ([cellb.dev#326](https://github.com/statewalker/cellb.dev/issues/326)). The format is read from
  the data, so CellB writes no marker of its own.
- **KV, Queues and Workflows run workerd's own services** in both storage formats, vendored
  unchanged (`scripts/vendor-workerd-services.mjs`, `scripts/vendor-workerd-workflows.mjs`), so
  they answer as `workerd serve` does, and KV and Queues store what `workerd serve --data-dir`
  stores, where it stores it. celld is deprecated: their data does not move between celld and
  CellB through a bucket.
- **workerd judges conformance** ([ADR](docs/adr/2026-12-04-workerd-is-the-reference.md)):
  P73 replays the real `workerd serve`, and each scenario where CellB still answers as celld did is
  pinned in `conformance/workerd-serve-differs.ts` until it is aligned. Scenarios not moved yet are
  still judged by their celld 0.6.3 recordings ([docs/conformance.md](docs/conformance.md)).
- **No Python Workers.** workerd runs them only from config.capnp; CellB has no Pyodide and refuses
  a `.py` main with a clear message ([cellb.dev#400](https://github.com/statewalker/cellb.dev/issues/400)).
  Python runs in a container class instead (`@statewalker/cellb-containers`).
- **The gates use no `AsyncLocalStorage`**, which browsers lack.
- **A browser origin has a fixed number of shards**, because an OPFS pool is exclusive per worker
  ([docs/browser-host.md](docs/browser-host.md)).
- **WebSockets travel over MessagePorts**, because a ServiceWorker cannot accept them. The client
  (`createWebSocketClass`) and the frames on the port are `webrun-http-browser`'s; the ends of a
  `WebSocketPair` are CellB's, with workerd's semantics. A port has no send buffer to measure, so
  the server end acknowledges the bytes of each message it dispatched and a client's
  `bufferedAmount` counts the bytes not acknowledged yet: the WHATWG signal a sender throttles on.
  workerd's server-side WebSocket has no `bufferedAmount`, and CellB's has none.
- **Each loaded Worker gets a realm of its own**, a worker thread in Node, or in a browser a
  Dedicated Worker when `isolateScript` is set (the browser `loadProject` sets it;
  `browserProjectRuntime` and the shard functions do not): as in celld's isolates, loaded code must
  not see the host's globals or env.
- **`idFromName` is synchronous**, with `@noble/hashes` instead of `crypto.subtle`, which is
  asynchronous only; Worker code relies on getting the id at once.
- **Ownership depends on the deployment**: a Web Lock per shard in an origin, celld's ownership
  records per cell on a fleet bucket
  ([docs/ownership-and-durability.md](docs/ownership-and-durability.md)).
- **Idle objects hibernate by default, as on workerd.** An object idle for `hibernateAfterMs`
  (default `DEFAULT_HIBERNATE_AFTER_MS`, 10 s, workerd's timeout; swept every max(1 s, half of it))
  loses its instance and its in-memory state. Storage, alarms and hibernatable WebSockets stay, and
  the next event, alarm or socket message constructs the class again (its
  `blockConcurrencyWhile` holds the event back). An event or `ctx.waitUntil()` work in
  flight, a response body still streaming or a standard (`accept()`ed) WebSocket keeps the object in
  memory. Set
  `hibernateAfterMs: false` on `createCellRuntime` or `loadProject` to keep objects until `close()`
  (before 0.25 that was the default). Tested on Node and in Chromium
  (`test/p07l-hibernation-default.test.ts`, `e2e-browser/hibernation.spec.ts`).
- **An idle database closes without letting go of its cell.** `closeDatabaseAfterMs` (longer than
  `hibernateAfterMs`, opt-in) also closes a hibernated object's SQLite handle, and the next event
  reopens it. The cell lease is kept: taking the cell again would start a new generation,
  whose first commit uploads the whole database. It is off by default because an in-memory database
  without a log or backup would come back empty; a cell whose last changes are not backed up yet
  stays open until they are.

Objects are kept in workerd's format in a bucket that `workerd serve` instances share
([docs/workerd-format.md](docs/workerd-format.md)), or in celld's for an existing celld fleet.
What CellB does not do yet is in [docs/gaps.md](docs/gaps.md); how it matches celld is in
[docs/celld-compatibility.md](docs/celld-compatibility.md), and service by service (KV, D1, R2,
Queues, Workflows, …) in [docs/services/](docs/services/). What is isolated, and what is not, is in
[docs/security.md](docs/security.md). The vocabulary is in [GLOSSARY.md](../../GLOSSARY.md).

### Dependencies, and why

- `@sqlite.org/sqlite-wasm` — SQLite in browsers (opfs-sahpool needs no COOP/COEP headers);
  `sqlite-vec` for celld's `sqlite_vec` flag.
- `@noble/hashes` — synchronous SHA-256 and HMAC for object ids.
- `@statewalker/webrun-rpc`, `webrun-http-streams`, `webrun-streams` — HTTP with streaming bodies
  over MessagePorts.
- `@statewalker/webrun-files` — the FilesApi for logs, backups and KV blobs;
  `webrun-http-browser` — the HTTP links over MessagePorts, the WebSocket client and its frames.
- Optional peers, for `@statewalker/cellb/site` only: `webrun-modules` (compiles a project's
  sources in the browser; it brings lightningcss-wasm and @jspm/core, about 30 MB),
  `webrun-site-builder` (the in-browser HTTP server), and `webrun-site-host` (hosts it in a
  ServiceWorker: `siteCompiler`, `hostSitesForWorker`). Projects that run a bundle (`{ bundle }`)
  need none of them, and their builds emit none of their assets.
- Optional peer, for `@statewalker/cellb/bundle` only: `webrun-bundler` (with esbuild-wasm, which
  the caller passes in).
- `worker-timers` — unthrottled heartbeat timers on a page's main thread.
- `buffer`, `events`, `util`, `assert`, `path-browserify`, and `pako` with `readable-stream`
  (`node:zlib`) — `nodejs_compat` in browsers.
- `@rivet-dev/durable-object-migrator` (its fetch-only client) and `devalue` — migration from
  Cloudflare: the export protocol of the Worker side, and the encoding of its KV values.

### What will surprise you

- **A Durable Object's fields are reset after 10 s without events.** Hibernation is on by default
  (from 0.25): keep what must outlive an idle period in storage, as on Cloudflare, or pass
  `hibernateAfterMs: false` (or a longer timeout) to `createCellRuntime` or `loadProject`.
- **`<cell>.sqlite-wal` and `<cell>.sqlite-shm` beside a cell's file in `nodeSqliteOpener(dir)`.**
  Cells run in WAL, so the latest commits can be in the `-wal` file while the cell is open. Copy
  the directory with every file, or with the project closed, when SQLite folds the WAL back in
  (`exportCellFiles` already expects that).
- **`ERR_MODULE_NOT_FOUND` for `…/src/…/*.js` when importing this repository's sources with plain
  `node`.** In the workspace the entry points are TypeScript; use vitest or tsx there, or the
  published package (`pnpm pack`).
- **`Durable Object <Class>/<id> is owned by another node`** (`CellOwnedElsewhereError`). Another live
  node owns the cell in the fleet bucket. Pass `peers` to route to it, or wait for it to release the
  cell or for its node lease to expire.
- **`Durable Object reset because …`** (`BrokenObjectError`, `durableObjectReset: true`). A commit
  did not become durable, the constructor's `blockConcurrencyWhile()` failed, or the cell lease was
  lost. A new stub's call builds a fresh instance; as on workerd, a stub whose call reached the reset
  instance keeps failing (but after a lost lease). When the object's own code reset it (a
  `blockConcurrencyWhile()` callback or its constructor threw, it called `ctx.abort()`), its callers
  get that error, marked `durableObjectReset`, as on workerd.
- **`unable to open database file`** from `nodeSqliteOpener(dir)` or `sqliteObjectStore(file)`. The
  directory does not exist; neither creates it. (`celld dev` creates `.celld/dev/` on its first run.)
- **`NoModificationAllowedError` in a browser.** Two workers opened the same OPFS pool. Each worker
  needs its own `pool`.
- **`storage quota exceeded writing …`** or **`ltx: cell … is open in another tab or worker`** with
  `bucket: { ltx }`: the origin's storage is full, or another tab's store holds the cell. See
  [docs/browser-host.md](docs/browser-host.md#what-breaks).
- **`A stub was used after it was disposed.`** Loaded code, or the Worker that loaded it, called a stub of the other
  side after `stub[Symbol.dispose]()`. A stub into a loaded Worker holds its value until disposed or
  garbage-collected ([docs/gaps.md](docs/gaps.md)).
- **`DataCloneError: Functions, RpcTargets and stubs cannot be sent to another node …`** A call to
  an object owned by another tab, worker or peer carried one of them, as an argument or a result.
  They pass by reference only within one runtime instance ([docs/gaps.md](docs/gaps.md)).
- **`DataCloneError: Only ctx.exports.<name>({ props }) stubs and class handles can be stored.`** A
  Durable Object stub or an `RpcTarget` was put into storage; only `ctx.exports` handles with props
  are storable.
- **Writes after the last backup are gone after a crash** when the storage is a periodic backup
  alone (`filesApiBackup`). That is its RPO; a log (`celldBucket`, `filesApiLtxLog`) has none.

### Commands

Run from `packages/cellb` after `pnpm install` at the repository root.

| Command | What it does |
|---|---|
| `pnpm test` | `test/` and `e2e/` (vitest). The `e2e/` tests skip without `CELLD_BIN`; with it, each run makes its own S3 bucket (`TEST_BUCKET`) on `RUSTFS_ENDPOINT`, or starts a RustFS of its own on a free port when that is unset. Every server a test starts takes a free port, so several checkouts can run at once. `pnpm test:unit` and `pnpm test:e2e` run one folder. |
| `pnpm typecheck` | TypeScript for `src/`, `test/`, `e2e/` and the browser pages |
| `pnpm build` | `dist/` as published: `tsc -p tsconfig.build.json`, the hand-written declarations, worker URLs pointed at the compiled `.js` (`scripts/build.mjs`); `pnpm pack` runs it |
| `node scripts/pack-check.mjs` | the package as published: packs it, checks the packed manifest (no `workspace:`/`catalog:` specifier, export targets present, every import of `dist/` and `vendor/` declared), installs the tarball with npm outside the workspace and runs it from plain Node, TypeScript and a Vite app in Chromium (`PW_CHROMIUM` for the binary) |
| `pnpm e2e` | Chromium tests (Playwright, `e2e-browser/`), on a dev server at a free port, with the same bucket setup as `pnpm test`. Chromium is found from `PW_CHROMIUM`, then Playwright's own, then the one `@sparticuz/chromium` packages in `node_modules`. |
| `pnpm e2e:firefox`, `pnpm e2e:webkit` | the same suite in Playwright's Firefox or WebKit (`npx playwright install firefox webkit`; `PW_BROWSERS` takes a comma-separated list). What differs in Firefox: [docs/browser-host.md](docs/browser-host.md#firefox-and-webkit). |
| `pnpm interop` | `e2e/` and the celld conformance in Node: `scripts/interop-env.sh` downloads the pinned celld and RustFS into `~/.cache/cellb-interop`, starts a shared RustFS on `127.0.0.1:9200` (`RUSTFS_PORT`), and sets `CELLD_BIN`, `ESBUILD_DIR`, `RUSTFS_ENDPOINT` |
| `pnpm interop:browser` | the same for Chromium |
| `pnpm probes:browser` | the exploratory probes in Chromium (`e2e-browser/probes`), measurements printed, not part of `pnpm e2e`; among them the storage labs: `ltx-lab` (SQLite over a cell's LTX files; `LTX_STORE=worker`, `LTX_SYNC=1`) and `sqlite-lab` (SQLite in N workers, six storage modes). Add a spec name to run one |
| `pnpm bench:cluster` | celld nodes and `cellb serve` nodes on one RustFS bucket (needs `scripts/interop-env.sh`): throughput and latency of celld-only, CellB-only and mixed clusters, failover after a `SIGKILL`, a graceful leave. See [bench/README.md](bench/README.md#hybrid-clusters) |
| `pnpm bench`, `pnpm bench:browser` | the numbers celld's site reported, measured for CellB: durability (one writer, acknowledged writes after a `SIGKILL`, durable write latency, failover), speed (stateless requests, waking a hibernated cell) and density (memory per resident cell), on Node and in Chromium. See [bench/README.md](bench/README.md); `bench/results/` holds the last recorded runs |
| `pnpm mutate`, `pnpm mutate:browser` | mutation harnesses in a throw-away copy, after a baseline run; `MUTANTS=0,3` runs a subset |
| `pnpm browser:dev` | the demo pages in `e2e-browser/pages`: `/` (one cell worker), `/sharded/`, `/backup/`, and `/host/`, the host app that runs a project folder |

### Releasing

Releases are made by CI, the same pipeline as the other statewalker monorepos
(`.github/workflows/ci.yml`). A change to the package carries a changeset (`pnpm changeset` at
the repository root); without one, the release planner (statewalker/statewalker-ci's
`scripts/release-changesets.mjs`) writes a patch for a package whose published contents changed.
On every push to `main`, after the `cellb` checks pass:

1. `version` applies the pending changesets in a "chore: version packages" pull request
   (versions, `CHANGELOG.md`). It never publishes. It opens the pull request with the
   `statewalker-release` GitHub App's token (organization variable `RELEASE_APP_CLIENT_ID`,
   secret `RELEASE_APP_KEY`), not `GITHUB_TOKEN`, so the checks run on it: GitHub does not run
   CI on what `GITHUB_TOKEN` pushes until a maintainer approves the run.
2. Once that pull request is merged, `pack` packs every public package whose version npm lacks
   (`pnpm pack`: `prepack` builds `dist/`, and `catalog:` ranges are resolved).
3. `publish` runs in the `npm` GitHub environment (only `main`, no approval) and publishes the
   tarballs at once with npm trusted publishing (OIDC, with provenance), creating a GitHub
   release per package. No npm token is stored in GitHub.

One-time setup on npm: `@statewalker/cellb` → Settings → Trusted publishing → GitHub Actions,
repository `statewalker/cellb.dev`, workflow `ci.yml`, environment `npm`. On GitHub: an
environment named `npm` whose deployment branch policy admits only `main`, with no required
reviewers. A new package's first version is published by
hand (`pnpm publish` in its directory, with the maintainer's 2FA), since a trusted publisher can
only be added to a package that exists.

The `cellb` job runs `node scripts/pack-check.mjs` before any of these: it checks exactly what
`publish` uploads. Run it locally to see the same.

## License

MIT. Vendored code keeps its own licence, named in each file's first line or a `LICENSE` beside it:
`conformance/celld-examples/` are Apache-2.0 (celld), `vendor/workerd-services/` and
`vendor/workerd-workflows/` are Apache-2.0 (workerd), `vendor/miniflare/` is
MIT OR Apache-2.0 (Miniflare) and Apache-2.0 (workerd's D1 client), `vendor/html-rewriter-wasm/` is
BSD-3-Clause, and `conformance/workerd-tests/` carry workerd's Apache-2.0.
