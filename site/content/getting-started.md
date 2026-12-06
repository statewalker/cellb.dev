---
title: Getting started
description: Install CellB, load a Workers project in Node or in a browser, and join a celld or workerd fleet.
tags: [guide, node, browser]
---

# Getting started

CellB (`@statewalker/cellb`) is a Durable Objects runtime written in TypeScript. It runs the same
Workers code in a browser and in Node.

Two words come up on every page. **celld** is Deno's server that runs Workers projects on a fleet
of machines sharing one bucket; CellB answers its recorded requests the same way and stores data in
its format. A **cell** is one Durable Object instance: its name, its SQLite database, and exactly
one owner at a time. The [glossary](/glossary/) defines the rest.

## Install

```sh
npm install @statewalker/cellb
npm install esbuild   # for loadProject and cellb build on Node (an optional peer dependency)
```

Node 22.13 or later is needed for `node:sqlite`; Node 24 is faster (it runs AsyncLocalStorage
without `async_hooks`). In a browser app, the bundler must handle
`new Worker(new URL("…", import.meta.url))`, which Vite does.

## Load a project

`loadProject(source, options)` has the same name and options in Node and in a browser. In Node it
takes a wrangler project folder and bundles its `main` with esbuild as it loads it; `data` is where
the cells are stored.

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
assets, since a static host cannot list a folder. Then, in a Dedicated Worker:

```ts
import { loadProject } from "@statewalker/cellb/browser";

const project = await loadProject("/apps/counter/", { data: "counter" });
```

A project is a `(Request) ⇒ Response` handler. Mount `project.fetch` on `node:http`, a
ServiceWorker or a test, and call `project.close()` when you are done: it takes final backups and
closes every database. A browser can also compile a project from its sources, with no build step:
see [Running in a browser](/guides/browser/).

## A Worker and a Durable Object, without a project folder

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

## Join a celld fleet

A project can run as a node of a celld fleet, next to celld nodes, on one S3-compatible bucket;
requests for any cell, at any node, reach the cell's owner:

```sh
AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… npx cellb serve ./counter \
  --bucket s3://cells/fleet-a --endpoint http://127.0.0.1:9200 --listen 127.0.0.1:8080
```

`cellb serve --format workerd` does the same next to `workerd serve --cluster-addr`. How cells move
between nodes is in [Ownership and durability](/architecture/ownership-and-durability/) and
[Storage formats](/compatibility/workerd-format/).

## Entry points

| Import | What it gives |
|---|---|
| `@statewalker/cellb` | the runtime (`createCellRuntime`, `createProjectRuntime`), `DurableObject` and `WorkerEntrypoint`, the ports and `CellStorage`, `celldBucket` and `workerdBucket`, the object stores |
| `@statewalker/cellb/node` | `loadProject` and `buildProject` (`cellb build`), `nodeSqliteOpener`, `loadNodeProject`, `startProjectShards`, celld's peer protocol and `startFleetNode` (`cellb serve`) |
| `@statewalker/cellb/browser` | `loadProject`, `browserProjectRuntime`, project shards in workers and tabs, `installProjectRouter` (the ServiceWorker side) |
| `@statewalker/cellb/tabs` | the tab and ServiceWorker sides of a project shared by the tabs, without the shard runtime |
| `@statewalker/cellb/site` | a project's sources compiled in the browser and served by an in-browser HTTP server |
| `@statewalker/cellb/bundle` | `bundleCompiler`: sources bundled in the browser with webrun-bundler on esbuild-wasm |

The full list, with the lower-level calls, is in the [package reference](/reference/package/).

## Next

- [How it works](/concepts/): cells, placement and ownership.
- [Services](/services/): what each Cloudflare binding does on CellB.
- [Migrating from Cloudflare](/guides/migrate-from-cloudflare/).
