---
title: Getting started
description: Install CellB, load a Workers project in Node or in a browser, and join a workerd cluster or a celld fleet.
tags: [guide, node, browser]
---

CellB (`@statewalker/cellb`) is a Durable Objects runtime written in TypeScript. It runs the same
Workers code in a browser and in Node. A Worker module and its Durable Object classes get
synchronous SQLite storage, input and output gates, stubs with `fetch` and RPC, alarms, WebSockets,
Worker Loaders and facets, all without modification.

Two words come up on every page. **workerd** is Cloudflare's open-source Workers runtime:
`workerd serve` runs a wrangler project, alone or as a cluster of machines sharing one bucket, and
CellB answers as it does and stores data in its format. (It has absorbed celld, Deno's fleet server,
whose bucket format CellB still supports for existing fleets.) A **cell** is one Durable Object instance: its name, its SQLite database, and exactly
one owner at a time. The [glossary](/glossary/) defines the rest.

## Install

```sh
npm install @statewalker/cellb
npm install esbuild   # for loadProject and cellb build on Node (an optional peer dependency)
```

The published package is JavaScript with type declarations. Node 22.13 or later is needed for
`node:sqlite`; Node 24 is faster (it runs AsyncLocalStorage without `async_hooks`). Two more entry
points have optional peer dependencies of their own:

- `@statewalker/cellb/bundle` needs `@statewalker/webrun-bundler`, and the caller passes
  esbuild-wasm, initialized;
- `@statewalker/cellb/site` needs `@statewalker/webrun-modules`, `@statewalker/webrun-site-builder`
  and `@statewalker/webrun-site-host`.

In a browser app, the bundler must handle `new Worker(new URL("…", import.meta.url))`, which Vite
does. The sources live in the [cellb.dev monorepo](https://github.com/statewalker/cellb.dev).

## Load a project

`loadProject(source, options)` has the same name and options in Node and in a browser. In Node it
takes a wrangler project folder and bundles its `main` with esbuild as it loads it. `data` is where
the cells are stored: a directory in Node (created if missing), an OPFS name in a browser. Leave it
out to keep everything in memory.

```ts
import { loadProject } from "@statewalker/cellb/node";

const project = await loadProject("./counter", { data: "./data" });
const res = await project.fetch(new Request("http://localhost/increment?name=alpha"));
console.log(project.unsupported); // configuration CellB does not run, e.g. []
await project.close();
```

A browser loads a project built ahead of time, on Node:

```sh
npx cellb build ./counter --out public/apps/counter
```

The folder holds `wrangler.json`, `worker.js`, `assets/` and `cellb.json`, the manifest of the
assets, since a static host cannot list a folder. Then, in a Dedicated Worker, the browser's
`loadProject` loads that folder by URL. Its `data` defaults to the project's `name`, and code
loaded through a Worker Loader runs in a Dedicated Worker of its own by default (`isolateScript`).

```ts
import { loadProject } from "@statewalker/cellb/browser";

const project = await loadProject("/apps/counter/", { data: "counter" });
```

A project is a `(Request) ⇒ Response` handler. Mount `project.fetch` on `node:http`, a
ServiceWorker or a test, and call `project.close()` when you are done: it takes final backups and
closes every database. A browser can also compile a project from its sources, with no build step:
see [Sources in a browser](../../packages/cellb/README.md#sources-in-a-browser-compile) in the
package reference.

## Entry points

The package has three entry points, one per host, and more for pages, bundling, hosting and
containers:

| Import | What it gives |
|---|---|
| `@statewalker/cellb` | the runtime (`createCellRuntime`, `createProjectRuntime` with `loadProjectBindings`), `DurableObject` and `WorkerEntrypoint`, the ports and `CellStorage`, `celldBucket` and `workerdBucket`, `browserClusterNode` and `relayTransport` (a browser in a workerd cluster), the object stores (`s3ObjectStore`, `memoryObjectStore`, `filesApiObjectStore`), `filesApiLtxLog`, `filesApiChangeLog`, `filesApiBackup`, `wasmMemoryOpener` (in-memory SQLite WASM), `workersAi`, links over ports, `CellRouter`, `createShardWorker`, the WebSocket classes, and the errors embedders catch |
| `@statewalker/cellb/node` | `loadProject` and `buildProject` (the `cellb build` command), `createFragmentHost`, `nodeSqliteOpener`, `sqliteObjectStore` (celld dev's local bucket), `loadNodeProject`, `startProjectShards` (a project over worker threads), `applyNodeD1Migrations`, celld's peer protocol (`startCelldPeerServer`, `celldPeers`), workerd's cluster protocol (`startWorkerdClusterPort`, `workerdPeers`, and the relay for browsers: `attachClusterBridge`, `serveClusterRelay`), and `startFleetNode` (the `cellb serve` command) |
| `@statewalker/cellb/browser` | `loadProject` (a `cellb build` folder by URL, or sources with a compiler), `browserProjectRuntime`, `startProjectShards`, `joinProjectShards` and `serveProjectShard` (shards in workers and tabs), `installProjectRouter` (the ServiceWorker side), `sahpoolOpener`, `idbObjectStore`, `serviceWorkerConnector` |
| `@statewalker/cellb/tabs` | the tab side and the ServiceWorker side of a project shared by the tabs (`joinProjectShards`, `installProjectRouter`, `shardOwner`) without the shard runtime: what a page and its ServiceWorker import |
| `@statewalker/cellb/site` | `createProjectSite`: a project's sources compiled in the browser and served by an in-browser HTTP server (`browserProjectRuntime({ site })`); `siteCompiler` for `loadProject`, and `siteHostOverPort` / `hostSitesForWorker` to host a worker's site from its page. Needs the optional peers `@statewalker/webrun-modules`, `@statewalker/webrun-site-builder` and `@statewalker/webrun-site-host` |
| `@statewalker/cellb/bundle` | `bundleCompiler`: a project's sources bundled in the browser for `loadProject`, with webrun-bundler on esbuild-wasm. Needs the optional peer `@statewalker/webrun-bundler`; the caller passes esbuild-wasm, initialized |
| `@statewalker/cellb/host-modules` | for bundlers other than CellB's own (webrun-bundler in a browser, say): the sources of `cloudflare:workers`, `node:*` and the Workers globals as CellB's realms provide them (`cellbHostModule`, `CELLS_GLOBALS_MODULE`) |
| `@statewalker/cellb/isolate-worker` | the Dedicated Worker that runs a Worker Loader's Worker in a realm of its own (`isolateScript`) |
| `@statewalker/cellb/container` | Cloudflare's container API over an engine: `createContainer` (`ctx.container`) and the `ContainerEngine` an engine implements; the engines are in `@statewalker/cellb-containers` |

The [package reference](/reference/package/) has more, and the [API reference](/api/cellb/)
every export.

## Lower-level calls

`loadProject` is built on calls you can use directly when you need more control:
`createCellRuntime` for a Worker you hand over as a module object, `loadNodeProject` for a wrangler
project in Node with your own SQLite opener, files and storage, and `browserProjectRuntime` for a
bundle in a browser worker.

### A Durable Object in Node: createCellRuntime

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
await runtime.fetch(new Request("http://local/counter/a")); // {"n":1}
await runtime.close();
```

The same code runs in this page. Only the SQL port differs: SQLite WASM in memory instead of
`node:sqlite` files.

```js cell echo
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { createCellRuntime, DurableObject, wasmMemoryOpener } from "@statewalker/cellb";

class Counter extends DurableObject {
  increment() {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS c (id INTEGER PRIMARY KEY, n INTEGER)");
    sql.exec("INSERT INTO c (id, n) VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET n = n + 1");
    return sql.exec("SELECT n FROM c WHERE id = 1").one().n;
  }
}

const runtime = createCellRuntime({
  worker: {
    Counter,
    default: {
      fetch: async (req, env) =>
        Response.json({ n: await env.COUNTER.getByName(new URL(req.url).pathname).increment() }),
    },
  },
  durableObjects: { COUNTER: { className: "Counter" } },
  openSql: wasmMemoryOpener(await sqlite3InitModule()),
});
invalidation.then(() => runtime.close());

const lines = [];
for (const path of ["/counter/a", "/counter/a", "/counter/b", "/counter/a"]) {
  const res = await runtime.fetch(new Request(`http://local${path}`));
  lines.push(`${path} → ${await res.text()}`);
}
display(html`<pre>${lines.join("\n")}</pre>`);
```

### A bundle in a browser worker: browserProjectRuntime

In a browser, cells live in SQLite WASM inside a Dedicated Worker, and requests arrive through a
ServiceWorker. `browserProjectRuntime` does not isolate Worker Loader code unless it is given an
`isolateScript`.

```ts
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { browserProjectRuntime } from "@statewalker/cellb/browser";

const host = await browserProjectRuntime({
  config,            // the parsed wrangler.jsonc
  code: { bundle },  // main, bundled for browsers (or { site } for the in-browser HTTP server)
  sqlite3: await sqlite3InitModule(),
  pool: "my-app",    // the OPFS SQLite pool; one per worker
  filesDir: "my-app-files",
});
const res = await host.runtime.fetch(new Request("http://browser/"));
```

Where the cells' data lives is a choice of the `bucket` option (of `browserProjectRuntime`, and of
the browser's `loadProject`):

| Storage | What it does |
|---|---|
| an OPFS pool (default) | One SQLite file per cell in the worker's opfs-sahpool pool. Needs no COOP/COEP headers; a pool belongs to one worker |
| `{ ltx, node }` | Each cell as celld keeps it: a snapshot and one LTX file per commit in OPFS, read page by page, so a cell's memory is its page cache. Compacts itself; needs cross-origin isolation |
| `{ idb, node }` | SQLite in memory, persisted through page-level logs in IndexedDB, whose conditional writes are atomic across tabs and workers |
| `{ opfs, node }` | A celld-layout bucket in this origin's OPFS: persistence without a server. Conditional writes are atomic only within one writer, so one tab or worker at a time should own its cells |
| `{ s3, node }` | A celld fleet bucket on S3 (or an S3-compatible store), shared with celld and Node nodes. The bucket must allow CORS for the page's origin, or be reached through a same-origin proxy |
| `{ store, node }` | Any `ObjectStore` you construct yourself |

## Join a workerd cluster

`workerd serve --cluster-addr` runs a project's Durable Objects on several machines that share one
bucket (`WORKERD_CLUSTER_BUCKET`) and a cluster key. Give the runtime instance a `workerdBucket` and
it keeps objects in workerd's format: its ids, its tables and its bucket layout.
With `workerdPeers` and `startWorkerdClusterPort` it is a node of the cluster: objects and their
alarms move between workerd and CellB when a node stops or its lease runs out, and live nodes call
each other's objects over workerd's cluster protocol (a `CONNECT` signed with the key, then Cap'n
Proto RPC). From the command line,
`cellb serve ./my-worker --format workerd --internal-listen 10.0.0.2:7000` does the same.

```ts title="cluster.ts"
import { s3ObjectStore, workerdBucket } from "@statewalker/cellb";
import {
  loadNodeProject,
  nodeSqliteOpener,
  startWorkerdClusterPort,
  workerdPeers,
} from "@statewalker/cellb/node";
import { MemFilesApi } from "@statewalker/webrun-files-mem";

const bucket = workerdBucket(s3ObjectStore({ endpoint, bucket: "b", prefix: "app", ...keys }), {
  scriptName: "my-worker", // the wrangler name: workerd's uniqueKey is <name>-<Class>
});
const key = process.env.WORKERD_CLUSTER_KEY;
const peers = workerdPeers(bucket, { key, scriptName: "my-worker" });
const { runtime } = await loadNodeProject("./my-worker", {
  openSql: nodeSqliteOpener("./data", { pageCapture: true }),
  files: new MemFilesApi(),
  storage: bucket,
  peers,
});
await startWorkerdClusterPort(runtime, bucket, { key, scriptName: "my-worker", port: 7000 });
```

A browser joins too: it cannot open TCP, so it reaches the cluster through a relay that
`attachClusterBridge(httpServer)` mounts as a WebSocket on a Node server, and the browser's
`loadProject` takes `bucket: { s3, node, format: "workerd", cluster: { key, bridge: "/cluster" } }`.
The relay holds no key. [Storage formats](/compatibility/workerd-format/) has the details, and
what still differs from workerd.

With workerd's telemetry variables set (`OTEL_EXPORTER_OTLP_ENDPOINT`, or `WORKERD_OTEL=1`), a
`cellb serve` node sends the traces and logs `workerd serve` sends: see
[Telemetry](/compatibility/telemetry/).

## Join an existing celld fleet

Give the runtime instance a `celldBucket` and it becomes a node of a celld fleet. It uses the same
bucket layout, ownership records and LTX log, so a cell can move between celld and CellB with no
conversion. This example uses the bucket `celld dev` keeps on disk (`.celld/dev/objects.sqlite3`,
there once `celld dev` has run). For a real fleet, pass `s3ObjectStore(…)`;
`loadProject(dir, { bucket })` takes the same `celldBucket(…)`.

```ts title="fleet.ts"
import { celldBucket } from "@statewalker/cellb";
import { loadNodeProject, nodeSqliteOpener, sqliteObjectStore } from "@statewalker/cellb/node";
import { MemFilesApi } from "@statewalker/webrun-files-mem";

const dir = "./counter"; // wrangler.jsonc and its `main`
const { runtime, unsupported } = await loadNodeProject(dir, {
  openSql: nodeSqliteOpener(), // in memory: every cell is restored from the bucket on first use
  files: new MemFilesApi(), // blob store for large KV values
  storage: celldBucket(sqliteObjectStore(`${dir}/.celld/dev/objects.sqlite3`), { node: "cellb-1" }),
});
console.log(unsupported); // configuration CellB does not support, e.g. []
await runtime.fetch(new Request("http://localhost/increment?name=a"));
await runtime.close(); // releases the cells, so celld can take them at once
```

From the command line, a project runs as a node of a celld fleet, next to celld nodes, on one
S3-compatible bucket; requests for any cell, at any node, reach the cell's owner:

```sh
AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… npx cellb serve ./counter \
  --bucket s3://cells/fleet-a --endpoint http://127.0.0.1:9200 --listen 127.0.0.1:8080
```

How cells move between nodes is in [Ownership and durability](/architecture/ownership-and-durability/).

## Containers (experimental)

A Durable Object can run a Python, PHP, shell or Node-compatible program beside it, through
Cloudflare's container API. celld runs containers with Docker; with `@statewalker/cellb-containers`,
CellB runs WASIX builds of them in [Wasmer](https://docs.wasmer.io/runtime/js/) sandboxes, or
Node-compatible tooling in [Lifo](https://lifo.sh), in Node and in browser workers, by default with
no network out and only the host files a FilesApi allows. Objects of a `containers` class get
`ctx.container` when `loadProject` gets an engine and the class an image under `cellb.containers`.

```ts title="containers.ts"
import { loadProject } from "@statewalker/cellb/node";
import { wasmerContainerEngine } from "@statewalker/cellb-containers";
import { Wasmer } from "@wasmer/sdk/node";

// One engine per node: each cell of a containers class gets ctx.container, a Wasmer sandbox
// of the image in its wrangler config (cellb.containers)
const engine = wasmerContainerEngine(new Wasmer());
const project = await loadProject("./python", { containers: engine });
await project.fetch(new Request("http://localhost/hello?cell=alpha")); // starts alpha's container
await project.close(); // destroys the project's containers
```

The [Containers](/services/containers/) page has the API and the differences from celld,
[Containers per node](/platform/containers/capacity/) how many one node runs, and
[Containers in a tab](/examples/containers-demos/) the demos. Two run live:
[Python in Wasmer](https://containers.cellb.dev/python/) and
[a notebook in Lifo](https://containers.cellb.dev/notebook/).

## Next steps

- [How it works](/concepts/): the core, the ports, ownership and durability.
- [Running in a browser](/guides/browser/): the four topologies, from one worker to shards shared
  by tabs.
- [Services](/services/): what each Cloudflare binding does on CellB.
- [Migrating from Cloudflare](/guides/migrate-from-cloudflare/).
- [Gaps](/compatibility/gaps/): what CellB does not do yet.
- [Glossary](/glossary/): what cell, runtime instance, host adapter and the other terms mean here.
- [Examples](/examples/): every project CellB is tested with, ready to run in this browser.
- [Sources in a browser](../../packages/cellb/README.md#sources-in-a-browser-compile): TypeScript
  and npm imports compiled in the browser, with no build step.
