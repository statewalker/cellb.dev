---
title: One cell model
kind: landing
tagline: CellB runs Workers and Durable Objects unchanged in a browser tab, in Node, and alongside workerd on one shared bucket. An architecture for rich, isomorphic applications built for people and for AI agents.
cta: { text: Get started, link: /getting-started/ }
links:
  - { text: How it works, link: /concepts/ }
  - { text: Try it here, link: "#try-it-in-this-tab" }
description: An isomorphic Durable Objects runtime that runs the same Workers code in a browser tab, in Node, and next to workerd.
tags: [concepts, browser, node]
---

CellB (`@statewalker/cellb`) runs Cloudflare Workers and their Durable Objects, unmodified, in a
**browser tab**, in **Node**, and side by side with **workerd** on one shared bucket.
A Worker module and its Durable Object classes get synchronous SQLite storage, input and output
gates, stubs with `fetch` and RPC, alarms, WebSockets, Worker Loaders and facets, wherever they run.

[workerd](https://github.com/cloudflare/workerd) is Cloudflare's open-source Workers runtime. Since
December 2026 it also does what celld did: `workerd serve ./wrangler.json` runs a wrangler project,
and `--cluster-addr` spreads its Durable Objects over machines that share one bucket. It is the
runtime CellB develops against and is judged by. celld itself is folded into workerd (celld.dev now
leads to workerd); CellB still reads and writes celld 0.6.3's bucket format, so existing celld
fleets keep working. A [cell](/glossary/) is one Durable Object instance: its name, its SQLite
database, and exactly one owner at a time.

```sh
npm install @statewalker/cellb
```

## Cells are the unit of the application

Build an application from cells, one for each user, document, room, workspace or agent, and the
same program can run entirely in a tab, entirely on servers, or across both, with each cell running
where it is needed. Placement is a deployment choice.

- **Isomorphic.** A Worker module and its Durable Object classes run unmodified in a browser tab,
  in Node, and on workerd. Where a cell runs is a deployment choice, not a rewrite.
- **Durable.** Each cell owns a synchronous SQLite database. Every commit is logged before the reply
  leaves, so every acknowledged write survives a crash.
- **Movable.** CellB stores cells exactly as workerd does (or as celld did). One cell can be served
  by workerd, then by CellB in Node, then by a browser, through one shared bucket and with no
  conversion.

## The code you already write

A Durable Object as Workers code is written today: a class that extends `DurableObject`, its state
in its own SQLite, and methods the Worker calls over RPC. CellB runs it unchanged.

```ts src="site/lib/demo/counter/project/src/index.ts"
```

## Try it in this tab

The Worker above runs here, in your browser, on CellB: no server answers these requests. Each card
is one `Counter`, the Durable Object named `alpha`, `beta` or `gamma`. A button sends one request
to the Worker's `fetch` (`POST /increment?name=alpha`, say), which makes one RPC call to that
counter's `increment()`, `decrement()` or `reset()`; the card shows the count it answers.

Each counter's SQLite runs in memory (SQLite WASM), and each commit is logged, before the answer
leaves, to a bucket in this site's IndexedDB, as a server node logs it to S3. Reload the page: the counts
are still there. Open this page in a second tab: one tab runs the Worker, the other sends it its
requests, and both tabs' cards follow every click. Close the tab that runs it, and the other takes
over from the same storage.

```js cell
import { counterCards } from "../lib/demo/counter/cards.ts";
display(counterCards(["alpha", "beta", "gamma"], invalidation));
```

Load it in Node, or in a browser from the folder `cellb build` writes:

```ts
// Node: a folder with wrangler.json(c), its `main` bundled with esbuild
import { loadProject } from "@statewalker/cellb/node";
const project = await loadProject("./counter", { data: "./data" });

// Browser, in a Dedicated Worker: the URL of a folder written by `cellb build`
import { loadProject } from "@statewalker/cellb/browser";
const project = await loadProject("/apps/counter/", { data: "counter" });

const res = await project.fetch(new Request("http://localhost/increment?name=alpha", { method: "POST" }));
```

## Supported services, measured against workerd

CellB stores objects in workerd's format, joins its clusters, and replays the answers of the real
`workerd serve`. Of the 71 scenarios `workerd serve` runs, CellB gives the same answers in 37; each
other one is pinned with its reason, in most of them because CellB still answers as celld did where
the two differ; those are being aligned with workerd. All 88 recorded scenarios are replayed in Node on every pull request and in Chromium in the
browser test suite; 15 are [known differences](/compatibility/gaps/). The per-feature table, with a
runnable example page for each check, is on the [compatibility](/compatibility/) page.

## Built to match workerd

`workerd serve --cluster-addr` runs Durable Objects on several machines that share one bucket.
CellB joins such a cluster as one more node, in Node or in a tab: it stores objects in workerd's
format, takes and releases them by workerd's ownership records, and speaks workerd's cluster
protocol to the other nodes. The tests run the real workerd, from its npm package, against CellB on
Node and in Chromium.

- **Storage in workerd's format.** `workerdBucket` keeps objects as `workerd serve` keeps them: its
  ids, its `_cf_KV` and `_cf_METADATA` tables, snapshots and per-commit page batches on a shared S3
  bucket. On Node, in a tab (OPFS, IndexedDB, S3) or with no bucket at all. Tests:
  [p70–p72, p76](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p72-workerd-bucket.test.ts),
  [Chromium](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/e2e-browser/workerd-bucket.spec.ts).
- **Objects and alarms move.** When a node stops cleanly, or its lease lapses, the next node claims
  the next epoch and restores the object, whichever runtime it is. Alarms follow through workerd's
  alarm index. The real workerd and CellB hand over counters and whole databases (every column type,
  FTS5, triggers, overflow pages, compaction, crashes) on one RustFS bucket. Tests:
  [p11o](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/e2e/p11o-workerd-rustfs.test.ts), [p11p](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/e2e/p11p-workerd-data.test.ts),
  [p74, p77](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p77-workerd-ownership.test.ts).
- **Calls between live nodes.** CellB serves and dials workerd's cluster port: an HTTP `CONNECT`
  signed with the cluster key, then a Cap'n Proto RPC session. `fetch`, WebSocket upgrades, stub
  calls and thrown errors reach the owner, whichever runtime it is. Tests:
  [p11q](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/e2e/p11q-workerd-cluster-calls.test.ts), [p75, p79](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p75-workerd-peers.test.ts).
- **Browsers in the cluster.** A tab cannot open TCP, so it reaches the cluster through a relay: one
  multiplexed pipe over a WebSocket or a MessagePort, piped to TCP on Node. The relay holds no key,
  dials only private addresses and refuses pages of other origins. Tabs call each other's objects,
  and workerd's. Tests: [p78](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p78-cluster-relay.test.ts),
  [four nodes in Chromium](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/e2e-browser/workerd-cluster.spec.ts).
- **Answers judged by workerd.** Every scenario that `workerd serve` can run is recorded on it, and
  CellB in workerd's format replays it. Where celld and workerd disagreed (D1, KV, Queues,
  Workflows, static assets), CellB still answers as celld did, each such scenario pinned with its
  reason until it is aligned. workerd's
  own Durable Object tests run on CellB too. Tests:
  [p73](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p73-workerd-serve-conformance.test.ts),
  [workerd's tests](/examples/conformance/).
- **From the command line.** `cellb serve --format workerd` starts a node next to
  `workerd serve --cluster-addr`: the same cluster key and bucket (`WORKERD_CLUSTER_KEY`,
  `WORKERD_CLUSTER_BUCKET`), its cluster port at `--internal-listen`. See
  [Storage formats](/compatibility/workerd-format/), which also says what still differs.
- **Telemetry in workerd's format.** With `OTEL_EXPORTER_OTLP_ENDPOINT`, a CellB node sends the
  traces and logs `workerd serve` sends, byte for byte: one trace per invocation, `fetch` and Durable
  Object calls as child spans, `console.*` as log records. With `WORKERD_OTEL=1` it writes the rows
  of workerd's bundled telemetry Worker under the cluster bucket's `services/telemetry/`. Tests:
  [p93](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p93-telemetry-otlp.test.ts)
  replays a recording of workerd 1.20261207.1. See
  [Telemetry](/compatibility/telemetry/).

## Where it runs

The runtime core knows nothing about its host. Ports supply SQLite, storage, leases and clocks; the
package has one entry point per host.

| Host | Entry point | How |
|---|---|---|
| In the browser | `@statewalker/cellb/browser` | SQLite WASM in Dedicated Workers: on OPFS pools, on LTX files in OPFS read page by page, or in memory with an IndexedDB log. Requests through a ServiceWorker, even at the origin's root; WebSockets over MessagePorts. A site's cells split into a fixed number of shards that the open tabs share; another tab takes over when one closes. `loadProject` loads the folder that `cellb build` writes, from any static host |
| On the server | `@statewalker/cellb/node` | `node:sqlite`, one file per cell. `loadProject` runs a wrangler project as `workerd serve` does. Loaded Workers in worker threads of their own. Speaks workerd's cluster protocol, and celld's peer protocol, to reach owners on other nodes |
| On a celld fleet's bucket | `celldBucket(…)` | celld 0.6.3's layout, for fleets started on celld: one S3-compatible bucket (S3, R2, MinIO, Tigris) shared by celld nodes, CellB nodes and browsers. Exactly one owner per cell, through celld's ownership records and node leases. A node whose lease lapses stops serving its cells before another node may take them |
| In a cluster, with workerd | `workerdBucket(…)` | workerd's ids, tables and bucket layout: objects move between `workerd serve` and CellB nodes, alarms with them. workerd's cluster port: object-to-object fetch, WebSockets and RPC between live nodes, both ways. Browser tabs and workers join through a relay that holds no key |

Read more in [Running in a browser](/guides/browser/), [Architecture](/architecture/) and
[Ownership and durability](/architecture/ownership-and-durability/).

## Built for rich applications, people and agents

IDE-class tools, agent platforms and collaborative apps all need the same thing: many small
stateful services that run close to whoever uses them, human or machine.

- **IDE-class applications.** Editors like VS Code and Theia split into a UI, workspace services
  and extension hosts that run locally or remotely behind one API. With CellB each of those parts is
  a cell: documents, workspaces, language services. Plugins run as loaded Workers, each in a realm of
  its own: a worker thread on Node, a Dedicated Worker in a browser with `isolateScript`. The same
  plugin runs beside the UI in a tab or on a server, and the code stays the same.
- **AI agents as Durable Objects.** An agent or conversation is a cell whose transcript lives in its
  own SQLite. Alarms drive long runs, SSE and WebSockets stream replies, and `env.AI` serves text
  generation and embeddings from any OpenAI-compatible model: llama.cpp, Ollama or a hosted API.
  Flue, pi and opencode already run on CellB. If a node stops during a model call, another node on
  the same bucket takes the cell and finishes the submission.
- **Isolated code that agents write.** Worker Loader bindings run code handed over at run time. On
  Node each loaded Worker gets a worker thread of its own. In a browser it gets a Dedicated Worker of
  its own only with `isolateScript`, which the browser `loadProject` sets by default;
  `browserProjectRuntime` and the shard functions do not. The loaded code gets its own globals and
  only the `env` you give it. Set `globalOutbound: null` to block its `fetch()`, or route its fetches
  through a Fetcher you control. It is not a sandbox for hostile code: see
  [Security and isolation](/guides/security/).
- **Local-first apps.** Cells answer from OPFS inside the tab, with no network and no server.
  Configure a cluster bucket and the same cells are logged in its format, so a server node can
  serve them when the tab is closed. [Try EmDash in your tab](https://emdash.cellb.dev/).
- **Apps for people and for agents.** A cell is an addressable endpoint with `fetch`, RPC and
  WebSockets. A person's UI and an agent's tool calls reach the same state through the same object,
  with one owner and one transaction model.
- **Workers without native binaries.** Run a wrangler project inside vitest, Node or Chromium, with
  no workerd binary. Tests of agent apps run offline against `@statewalker/fake-openai`.

## Tools

The tools that build apps are Durable Object apps too: an ESM CDN, a server for a project's own
code, a bundler, an Astro builder and a notebook compiler. Like any CellB project, they run on
Wrangler, workerd, Node and in a tab, and so does what they build.

| Tool | What it does | API |
|---|---|---|
| [ESM CDN](/platform/esm-cdn/) | npm packages as ES modules from your own origin: resolved, downloaded once into a package store, transformed file by file (TypeScript, CommonJS, CSS) and served immutable. No install step, no third-party CDN at run time | `GET /npm/browser/react-dom@19/client?graph` |
| [User code as ESM](/platform/esm-cdn/) | a project's files, frozen into snapshots named by their hash and served one module at a time: TSX straight into the browser, npm imports bound to the CDN. For editors, playgrounds and agents that write code | `POST /p/<id>/snapshots` → `<base>~/index.html` |
| [Bundler](/platform/bundler/) | a project bundled with esbuild-wasm into one Worker that Wrangler, celld and CellB run as they get it: a download, a wrangler project, a Worker Loader payload. Small builds run in a Durable Object, large ones on a Node runner | `POST /builds` → `/b/<id>/project.zip` |
| [Astro builder](/platform/astro-builder/) | Astro sites built from their sources without Node or Vite: config and integrations, compiler-rs as WebAssembly, server and client bundles. EmDash's 240 routes build in a Durable Object; a small Astro app builds in your tab | `POST /builds` (an `astro.config.*` project) |
| [Notebooks](/platform/notebooks/) | Markdown and Observable Notebook Kit documents compiled to live pages inside a Durable Object; their cells import d3, Plot and any npm package from the same origin | `POST /nb/<site>/build` → `/nb/<site>/<page>.html` |
| [One build, every host](/platform/) | each tool, and what it builds, runs unchanged on Wrangler (workerd), celld and CellB in Node, and the tools run in a browser tab too: checked end to end on each host, with Astro, EmDash and notebooks | `scripts/e2e.ts all` |

## Real applications

Large Cloudflare apps that CellB did not write, running in a tab. The examples install CellB from
npm as its users do (they use its current release). A CI job, started by hand, also runs them on
CellB as the next release would publish it. Running them found gaps in CellB, which are now closed.
The first two are published as live demos: open one and the app runs in your tab.

### A CMS in a tab, from static files

![EmDash's post editor, running in a browser tab on CellB, after publishing a post with a featured image](./media/emdash-admin-in-tab.png)

EmDash, the Astro CMS, runs unchanged from its Cloudflare build: D1, KV sessions, R2 media, a cron
trigger, passkeys. A plain file server hands the browser the files and is then stopped. The setup
wizard, sign-in, editor and media library all keep working, and the post is still there after the
tab is reopened. [Open the live demo](https://emdash.cellb.dev/) ·
[How it is wired](/examples/emdash/)

### Built from source, in the same tab

![The host tab's build log: EmDash's 225 routes built in the browser in about 73 seconds](./media/emdash-built-in-tab.png)

Astro's compiler and esbuild run as WebAssembly in workers, with packages from the npm registry kept
in a package store that is itself a Durable Object. EmDash's 240 routes build in about 55 s warm
and 80 s cold (4-CPU machine, Chrome for Testing 158) and run on CellB at once, each cell kept in
OPFS as LTX files, celld's one-file-per-commit page log. [Open the live demo](https://astro.cellb.dev/) ·
[How it is wired](/examples/astro-in-browser/)

### Agents

- [Flue agent app](/examples/flue/): a full Agents SDK app, built with Flue's own Cloudflare build,
  in Node and in Chromium; in Node, a second node finishes a conversation whose node stopped mid
  model call.
- [pi and opencode](/examples/agents/): coding agents in Durable Objects, offline against a fake
  OpenAI-compatible model.

See [all examples and demos](/examples/).

## In a cluster

The same project joins servers when you need them, as a node of a workerd cluster, next to
`workerd serve --cluster-addr`:

```ts title="cluster.ts"
import { s3ObjectStore, workerdBucket } from "@statewalker/cellb";
import {
  loadNodeProject,
  nodeSqliteOpener,
  startWorkerdClusterPort,
  workerdPeers,
} from "@statewalker/cellb/node";
import { MemFilesApi } from "@statewalker/webrun-files-mem";

// The bucket and prefix of WORKERD_CLUSTER_BUCKET, shared with `workerd serve --cluster-addr`
const bucket = workerdBucket(s3ObjectStore({ endpoint, bucket: "b", prefix: "app", ...keys }), {
  scriptName: "my-worker", // the wrangler name: workerd's uniqueKey is <name>-<Class>
});
const key = process.env.WORKERD_CLUSTER_KEY; // the cluster's shared key

// Calls for objects another node owns go to it, over workerd's cluster protocol
const peers = workerdPeers(bucket, { key, scriptName: "my-worker" });
const { runtime } = await loadNodeProject("./my-worker", {
  openSql: nodeSqliteOpener("./data", { pageCapture: true }),
  files: new MemFilesApi(),
  storage: bucket,
  peers,
});

// workerd nodes (and other CellB nodes) reach this node's objects here
await startWorkerdClusterPort(runtime, bucket, { key, scriptName: "my-worker", port: 7000 });

// Or from the command line:
//   cellb serve ./my-worker --format workerd --internal-listen 10.0.0.2:7000
```

On the bucket of an existing celld fleet, each object is restored from it on first use:

```ts title="fleet.ts"
import { celldBucket, s3ObjectStore } from "@statewalker/cellb";
import { loadProject } from "@statewalker/cellb/node";

// The same project on the bucket celld nodes use: each object is restored from it on first use
const project = await loadProject("./project", {
  bucket: celldBucket(s3ObjectStore({ endpoint, bucket, region, accessKeyId, secretAccessKey }), {
    node: "cellb-1",
  }),
});

const res = await project.fetch(new Request("http://localhost/?name=alice"));
console.log(await res.json()); // {"name":"alice","n":…}, the count celld nodes see too
await project.close(); // releases the objects, so celld can take them at once
```

## One writer and no lost writes

A cell is safe when only one runtime instance writes it at a time and every acknowledged write can
be restored somewhere else. On a shared bucket, CellB uses the ownership protocol of the runtime it
shares it with, celld's or workerd's, to guarantee both.

1. **Take.** The first owner writes the cell's ownership record (`leader.json` in a workerd
   bucket, `own.json` in a celld one) only if none exists. Each later owner raises the record's
   epoch, a counter that shuts out the previous owner, with a conditional write.
2. **Run.** One event runs at a time, as Cloudflare's input and output gates order them. The first
   SQL statement opens a transaction that commits at the end of the event.
3. **Log.** Each commit is written to the bucket as an LTX file. A new owner's first commit is a full
   snapshot. A reply leaves only once its write is durable.
4. **Move.** Closing releases the record. The next owner, whether workerd, Node or a tab, restores the
   latest snapshot and the commits after it, and continues.

## Measured and reproducible

The rows celld's site reported, measured for CellB on Node and in Chromium by the benchmark in the
repository, from its last recorded run (one 4-vCPU VM with 16 GB, Node v22.23.4, headless Chromium;
measured 2026-11-07, trivial cells). These are CellB's own costs, not a fleet's, and not a
comparison with celld's numbers, which come from other hardware.

| | Node | Chromium | |
|---|---|---|---|
| Writers per cell (epoch-fenced) | 1 | 1 | |
| Acknowledged writes lost on SIGKILL (of 300) | 0 | — | RPO=0 |
| Durable write latency (bucket 90 ms away, simulated) | ~92 | — | ms |
| CellB's own cost per durable write | 0.75 | — | ms |
| Commit to OPFS (local) | — | 7.6 | ms |
| Failover after node loss, 0 lost | ~9 | — | s |
| Stateless request p50 / p99, in process | 0.01 / 0.05 | ≤0.10 | ms |
| Stateless throughput per thread, in process | ~62k | ~46k | req/s |
| Wake a hibernated cell | ~0.17 | ~0.90 | ms |
| RAM per resident cell | 0.16 | 0.10 | MB |
| Resident cells per 8 GB node | ~40,000 | — | cells |

Failover is mostly the node lease: a second node may take a cell only after the first node's 10 s
lease expires. Chromium's memory row is SQLite WASM's heap alone; the browser's processes grow by
more, as [Cells per browser](/guides/browser-capacity/) measures.

**workerd and CellB, under the same load.** One wrangler project, served by workerd, by CellB on
Node, and by CellB in Chromium, with 1 to 128 clients each sending requests back to back. At 32
clients, CellB on Node over HTTP reaches 69–96% of workerd's throughput, idles at 67 MB of memory
(PSS) against workerd's 49 MB, and every runtime, workload and load ran with 0 errors.

[Benchmarks](/benchmarks/) has every row, the load tables, and how to reproduce them with
`pnpm bench`, `pnpm bench:browser` and `pnpm bench:runtimes`.

## Live demos

Each of these runs in your browser tab, on CellB:

- [EmDash served from a tab](https://emdash.cellb.dev)
- [Astro, EmDash included, built in the tab](https://astro.cellb.dev)
- [All published examples](https://examples.cellb.dev)

## How it is checked

Each scenario is recorded on the real runtimes and replayed against CellB in Node and in Chromium:
`workerd serve`, celld's examples, CellB's own probe projects and workerd's Durable Object tests. workerd is the
reference ([ADR](/compatibility/workerd-is-the-reference/)); the per-feature table is on the
[compatibility](/compatibility/) page.

## Build once, place every cell where it belongs

Start from a Worker you have, run it in Node or a tab, and join a workerd cluster (or an existing
celld fleet) when you need servers. [Read the docs](/getting-started/) or
[view the code on GitHub](https://github.com/statewalker/cellb.dev).
