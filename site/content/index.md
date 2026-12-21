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

[workerd](https://github.com/cloudflare/workerd) is Cloudflare's open-source Workers runtime and
CellB's reference: CellB stores objects in workerd's format, joins `workerd serve` clusters and is
tested against its answers. A [cell](/glossary/) is one Durable Object instance: its name, its
SQLite database, and exactly one owner at a time.

```sh
npm install @statewalker/cellb
```

## Cells are the unit of the application

Build an application from cells, one for each user, document, room, workspace or agent, and the
same program can run entirely in a tab, entirely on servers, or across both, with each cell running
where it is needed.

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

The same Worker loads in Node from its folder, or in a browser from the folder `cellb build`
writes: see [Getting started](/getting-started/#load-a-project).

## Matches workerd

`workerd serve` records answers for 71 scenarios, and CellB matches 37 of them. Most of the other
34 differ because CellB still answers as celld did, and they are being aligned. 15 scenarios are
known differences, listed on [Known gaps](/compatibility/gaps/). All 88 recorded scenarios are
replayed in Node on every pull request and in Chromium; the per-feature table, with a runnable page
for each check, is on [Compatibility](/compatibility/).

- **Storage in workerd's format.** `workerdBucket` keeps objects as `workerd serve` keeps them: its
  ids, its tables, snapshots and per-commit page batches on a shared S3 bucket, or in a tab's OPFS
  or IndexedDB.
- **Objects and alarms move.** When a node stops or its lease lapses, the next node, workerd or
  CellB, claims the object and restores it; alarms follow.
- **Calls between live nodes.** CellB serves and dials workerd's cluster port, so `fetch`,
  WebSocket upgrades and RPC reach an object's owner, whichever runtime it is. A tab joins through
  a relay that holds no key.
- **Telemetry in workerd's format.** A CellB node sends the OTLP traces and logs `workerd serve`
  sends, byte for byte apart from ids, times and stacks: see [Telemetry](/compatibility/telemetry/).

## Where it runs

The runtime core knows nothing about its host. Ports supply SQLite, storage, leases and clocks; the
package has one entry point per host.

- **In the browser** (`@statewalker/cellb/browser`): SQLite WASM in Dedicated Workers, on OPFS or
  in memory with an IndexedDB log, reached through a ServiceWorker. The open tabs share a site's
  cells, and another tab takes over when one closes. `loadProject` loads the folder `cellb build`
  writes, from any static host.
- **On the server** (`@statewalker/cellb/node`): `node:sqlite`, one file per cell. `loadProject`
  runs a wrangler project as `workerd serve` does, loaded Workers in worker threads of their own.
- **In a cluster, with workerd** (`workerdBucket(…)`): workerd's ids, tables and bucket layout, so
  objects and their alarms move between `workerd serve` and CellB nodes, and live nodes call each
  other over workerd's cluster port. Browser tabs join through a relay that holds no key.
- **On a celld fleet's bucket** (`celldBucket(…)`): existing celld 0.6.3 fleets keep working:
  CellB still reads and writes their bucket format, deprecated with celld, with exactly one owner
  per cell. New data is kept in workerd's format.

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
- **Isolated code that agents write.** Worker Loader bindings run code handed over at run time,
  each loaded Worker in a thread or Dedicated Worker of its own, with only the `env` you give it.
  Set `globalOutbound: null` to block its network. It is not a sandbox for hostile code: see
  [Security and isolation](/guides/security/).
- **Local-first apps.** Cells answer from OPFS inside the tab, with no network and no server.
  Configure a cluster bucket and the same cells are logged in its format, so a server node can
  serve them when the tab is closed. [Try EmDash in your tab](https://emdash.cellb.dev/).
- **Apps for people and for agents.** A cell is an addressable endpoint with `fetch`, RPC and
  WebSockets. A person's UI and an agent's tool calls reach the same state through the same object,
  with one owner and one transaction model.
- **Workers without native binaries.** Run a wrangler project inside vitest, Node or Chromium, with
  no workerd binary. Tests of agent apps run offline against a fake OpenAI-compatible server
  (`examples/fake-openai` in the repository).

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
npm as its users do, each at the release range in its `package.json`. The first two are live
demos: open one and the app runs in your browser.

### A CMS in a tab, from static files

![EmDash's post editor, running in a browser tab on CellB, after publishing a post with a featured image](./media/emdash-admin-in-tab.png)

EmDash, the Astro CMS, runs unchanged from its Cloudflare build: D1, KV sessions, R2 media, a cron
trigger, passkeys. A plain file server hands the browser the files and is then stopped. The setup
wizard, sign-in, editor and media library all keep working, and the post is still there after the
tab is reopened. [Open the live demo](https://emdash.cellb.dev/) ·
[How it is wired](/examples/emdash/)

### Built from source, in the same tab

![The host tab's build log: EmDash's 240 routes built in the browser](./media/emdash-built-in-tab.png)

Astro's compiler and esbuild run as WebAssembly in workers, with packages from the npm registry kept
in a package store that is itself a Durable Object. EmDash's 240 routes build in about 54 s warm
and 79 s cold (4-CPU machine, Chrome for Testing 158) and run on CellB at once, each cell kept in
OPFS as LTX files, celld's one-file-per-commit page log. [Open the live demo](https://astro.cellb.dev/) ·
[How it is wired](/examples/astro-in-browser/)

### Agents

- [Flue agent app](/examples/flue/): a full Agents SDK app, built with Flue's own Cloudflare build,
  in Node and in Chromium; in Node, a second node finishes a conversation whose node stopped mid
  model call.
- [pi and opencode](/examples/agents/): coding agents in Durable Objects, offline against a fake
  OpenAI-compatible model.

See [all examples and demos](/examples/).

## Read further

- **In a cluster.** Join a workerd cluster, or an existing celld fleet, from code or with
  `cellb serve`: [Getting started](/getting-started/#join-a-workerd-cluster).
- **One writer, no lost writes.** How a cell keeps one owner and every acknowledged write:
  [Ownership and durability](/architecture/ownership-and-durability/).
- **Measured.** CellB's own costs on Node and in Chromium, and workerd and CellB under the same
  load: [Benchmarks](/benchmarks/).
- **How it is checked.** Every scenario recorded on the real runtimes and replayed against CellB:
  [Compatibility](/compatibility/) and [Conformance](/compatibility/conformance/).

## Build once, place every cell where it belongs

Start from a Worker you have, run it in Node or a tab, and join a workerd cluster (or an existing
celld fleet) when you need servers. [Read the docs](/getting-started/) or
[view the code on GitHub](https://github.com/statewalker/cellb.dev).
