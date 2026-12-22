# Durable Object facets

A facet is a Durable Object whose class comes from code loaded at run time, attached to a parent
object: `this.ctx.facets.get(name, () => ({ class }))`. Each facet has its own SQLite database and
is stored alongside its parent, as celld stores it.

```jsonc
{
  "name": "facets",
  "main": "index.js",
  "compatibility_date": "2026-01-01",
  "worker_loaders": [{ "binding": "LOADER" }],
  "durable_objects": {
    "bindings": [{ "name": "SUPERVISOR", "class_name": "Supervisor" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Supervisor"] }]
}
```

```js
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

// The code of the facet. A real application would load it from a bundle,
// a database, or a request; here it is a string so the example is one file.
const CODE = `
  import { DurableObject } from "cloudflare:workers";
  export class App extends DurableObject {
    async fetch() {
      const n = this.ctx.storage.kv.get("n") ?? 0;
      this.ctx.storage.kv.put("n", n + 1);
      const greeting = await this.env.GREETER.greet("facet");
      return new Response(String(n) + ":" + greeting);
    }
  }
`;

export class Greeter extends WorkerEntrypoint {
  greet(name) {
    return `${this.ctx.props.greeting}, ${name}`;
  }
}

export class Supervisor extends DurableObject {
  fetch(request) {
    const worker = this.env.LOADER.get("app-v1", () => ({
      compatibilityDate: "2025-01-01",
      mainModule: "app.js",
      modules: { "app.js": CODE },
      env: {
        GREETER: this.ctx.exports.Greeter({
          props: { greeting: "hello" },
        }),
      },
    }));
    const facet = this.ctx.facets.get("app", () => ({
      class: worker.getDurableObjectClass("App"),
    }));
    return facet.fetch(request);
  }
}

export default {
  fetch(request, env) {
    return env.SUPERVISOR.getByName("only").fetch(request);
  },
};
```

This is celld's `facets` example ([conformance/celld-examples/facets](../../conformance/celld-examples/facets/index.js)), copied
unchanged and run by the conformance suite on Node and in Chromium.

## A facet runs with its loaded Worker and is stored with its parent

- A facet of loaded code runs inside that loaded Worker's realm ([Dynamic Workers](dynamic-workers.md)),
  with its own SQLite.
- Its commits are logged through the parent's storage, as on celld. Each facet has its own
  database and LTX stream at `cells/<root>/facets/<SHA-256(name)[0..16] hex>/ltx/…`, written under
  the root's epoch.
- When the facet opens under the root's lease, its database is rebuilt from that storage, the same
  way the root's is, and its rows are rescoped to the current run.
- On Node and Bun, with a data directory (`loadProject(dir, { data })`, the fragment host's
  `<data>/fragments/<id>/`), its database is a file there named by the parent's facet key, as a facet
  of the project's own class is: `<Class>_<id>_facets_<segment>.sqlite`, or in workerd's storage
  format `<uniqueKey>/<id>.<n>.sqlite` beside its parent, as workerd serve keeps it, numbered in the
  parent's `<id>.facets` with its own facets (in workerd's tables, the parent's format's). It outlives the process,
  and a `deleted_classes` migration of the parent's class deletes it with the parent's file. Without
  a data directory it is a temporary file, lost when the isolate ends.

## A facet's own id

`ctx.facets.get(name, () => ({ class, id }))` gives the facet that `id` as its `ctx.id`, also for
classes from loaded code. partyserver's `this.name` is then the name of the facet's id instead of
its parent's. Either way, the facet's storage is still found by the facet's name.

## Aborting and deleting a facet

- **`ctx.facets.abort(name, reason)`** restarts the facet. Calls on stubs taken before the abort
  reject with `reason` (by default `Facet "<name>" was aborted`). The database stays: the next
  `ctx.facets.get(name, …)` returns a stub to a fresh instance over the same storage, which may be
  of another class. A class of loaded code runs in its isolate, one of the host's (handed to loaded
  code, say as `ctx.exports.X` in its env) in the host: where the facet ran before lets its
  database go before the next class opens it, so one realm holds it at a time
  (`test/p07k-facet-new-class.test.ts`).
- **`await ctx.facets.delete(name)`** deletes the facet's storage. In workerd's storage format on
  a local store (a data directory or an OPFS pool, no bucket) it does what workerd serve does: the
  facet ends (its database and its own facets' closed), then their files go
  (`<id>.<n>.sqlite`, deepest first), started or not, while `<id>.facets` keeps their numbers, so
  a facet made again with that name gets its number back (`test/p08j-workerd-serve-data-dir.test.ts`),
  for facets of loaded code on Node too (their isolate closes them first).
  Otherwise (celld's format, a bucket, facets of loaded code in a browser's isolate) it empties the facet
  (`deleteAll()`) and restarts it, if the facet has been started since its parent woke; a facet
  not started yet keeps its storage there. Calls on stubs taken before it reject with
  `Facet "<name>" was deleted`; a later `get` starts the facet again.

## How it is checked

celld's `facets` example and CellB's `facets-api` project, on Node and in Chromium. partyserver
Servers are also loaded at run time and run as facets, over HTTP and WebSockets
(`test/p36-partyserver.test.ts`, `e2e-browser/partyserver.spec.ts`).
