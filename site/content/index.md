---
title: One cell model
kind: landing
tagline: CellB runs Workers and Durable Objects unchanged in a browser tab, in Node, and alongside workerd (or celld) on one shared bucket. An architecture for rich, isomorphic applications built for people and for AI agents.
cta: { text: Get started, link: /getting-started/ }
links:
  - { text: How it works, link: /concepts/ }
  - { text: Try it here, link: "#try-it-in-this-tab" }
description: An isomorphic Durable Objects runtime that runs the same Workers code in a browser tab, in Node, and next to workerd and celld.
tags: [concepts, browser, node]
---

# One cell model for the browser, the server and the cloud

CellB (`@statewalker/cellb`) runs Cloudflare Workers and their Durable Objects, unmodified, in a
**browser tab**, in **Node**, and side by side with **workerd** and **celld** on one shared bucket.
A Worker module and its Durable Object classes get synchronous SQLite storage, input and output
gates, stubs with `fetch` and RPC, alarms, WebSockets, Worker Loaders and facets, wherever they run.

```sh
npm install @statewalker/cellb
```

[Get started](/getting-started/) · [How it works](/concepts/) · [Services](/services/) ·
[Compatibility](/compatibility/) · [Live demos](#live-demos)

## Why it is built this way

- **Isomorphic.** A Worker module and its Durable Object classes run unmodified in a browser tab,
  in Node, and on workerd or celld. Where a cell runs is a deployment choice, not a rewrite.
- **Durable.** Each cell owns a synchronous SQLite database. Every commit is logged before the reply
  leaves, so every acknowledged write survives a crash.
- **Movable.** CellB stores cells exactly as workerd does, or exactly as celld does. One cell can be
  served by workerd or celld, then by CellB in Node, then by a browser, through one shared bucket.

## The code you already write

A Durable Object as Workers code is written today: a class that extends `DurableObject`, its state
in its own SQLite, and methods the Worker calls over RPC. CellB runs it unchanged.

```ts src="apps/website/src/demo/counter/project/src/index.ts"
```

## Try it in this tab

The Worker above, imported as it is from the repository, runs here on CellB, with its SQLite in
memory (SQLite WASM). Each click is one request through the Worker's `fetch`, one RPC call to the
counter's `increment()`, and one committed write:

```js cell echo
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { createCellRuntime, wasmMemoryOpener } from "@statewalker/cellb";
import * as worker from "../../apps/website/src/demo/counter/project/src/index.ts";

const runtime = createCellRuntime({
  worker,
  durableObjects: { COUNTER: { className: "Counter" } },
  openSql: wasmMemoryOpener(await sqlite3InitModule()),
});
invalidation.then(() => runtime.close());
```

```js cell echo
const name = view(Inputs.radio(["alpha", "beta", "gamma"], { label: "Counter", value: "alpha" }));
```

```js cell echo
const clicks = view(Inputs.button("Send a request"));
```

```js cell echo
clicks; // runs again on every click
const res = await runtime.fetch(new Request(`http://localhost/increment?name=${name}`));
display(html`<code>GET /increment?name=${name}</code> → <code>${await res.text()}</code>`);
```

Load it in Node, or in a browser from the folder `cellb build` writes:

```ts
// Node: a folder with wrangler.json(c), its `main` bundled with esbuild
import { loadProject } from "@statewalker/cellb/node";
const project = await loadProject("./counter", { data: "./data" });

// Browser, in a Dedicated Worker: the URL of a folder written by `cellb build`
import { loadProject } from "@statewalker/cellb/browser";
const project = await loadProject("/apps/counter/", { data: "counter" });

const res = await project.fetch(new Request("http://localhost/increment?name=alpha"));
```

## Where it runs

| Host | Entry point | How |
|---|---|---|
| In the browser | `@statewalker/cellb/browser` | SQLite WASM in Dedicated Workers on OPFS; requests through a ServiceWorker; WebSockets over MessagePorts; a site's cells split into shards the open tabs share |
| On the server | `@statewalker/cellb/node` | `node:sqlite`, one file per cell; `loadProject` runs a wrangler project as celld deploys it; loaded Workers in worker threads |
| With celld | `celldBucket(…)` | one S3-compatible bucket shared by celld nodes, CellB nodes and browsers; exactly one owner per cell through leases |
| With workerd | `workerdBucket(…)` | workerd's ids, tables and bucket layout, and its cluster port: objects and alarms move between `workerd serve` and CellB |

Read more in [Running in a browser](/guides/browser/), [Architecture](/architecture/) and
[Ownership and durability](/architecture/ownership-and-durability/).

## Real applications

![EmDash's admin, served from a browser tab by CellB](./media/emdash-admin-in-tab.png)

EmDash, an Astro CMS built for Cloudflare, runs on CellB in Node and served statically to a
browser, and Astro apps (EmDash included) are built from their sources in a tab and run there.
Flue, pi and opencode agents run in Durable Objects. See the [examples](/examples/).

## Live demos

Each of these runs in your browser tab, on CellB:

- [EmDash served from a tab](https://emdash.cellb.dev)
- [Astro, EmDash included, built in the tab](https://astro.cellb.dev)
- [All published examples](https://examples.cellb.dev)

## How it is checked

Each scenario is recorded on the real runtimes and replayed against CellB in Node and in Chromium:
celld's examples, CellB's own probe projects and workerd's Durable Object tests. workerd is the
reference ([ADR](/compatibility/workerd-is-the-reference/)); the per-feature table is on the
[compatibility](/compatibility/) page, and the measurements are in [Benchmarks](/benchmarks/).
