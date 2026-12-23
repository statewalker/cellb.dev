# Durable Objects

A Durable Object class is a project's stateful code. Each object is a **cell**, a single SQLite
database that is owned, logged and moved as a unit ([Glossary](../../../../GLOSSARY.md)). CellB stores a cell
exactly as celld does, so the same object can be served by celld, then by CellB in Node, then by a
browser, and back ([celld
compatibility](../celld-compatibility.md#the-same-cell-is-stored-the-same-way)).

```jsonc
{
  "name": "counter",
  "main": "index.js",
  "compatibility_date": "2026-01-01",
  "durable_objects": {
    "bindings": [{ "name": "COUNTER", "class_name": "Counter" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Counter"] }]
}
```

```js
export class Counter {
  constructor(state, env) {
    this.state = state;
  }
  async fetch(request) {
    let n = (await this.state.storage.get("n")) ?? 0;
    n++;
    await this.state.storage.put("n", n);
    return Response.json({ n, url: request.url });
  }
}
export default {
  async fetch(request, env) {
    const name = new URL(request.url).searchParams.get("name") ?? "default";
    const id = env.COUNTER.idFromName(name);
    return env.COUNTER.get(id).fetch(request);
  },
};
```

This is celld's `counter` example ([conformance/celld-examples/counter](../../conformance/celld-examples/counter/index.js)),
copied unchanged and run by the conformance suite on Node and in Chromium.

## A cell is stored as celld stores it

- **Ids** are derived from the script name and class as celld derives them, synchronously.
- **Storage** uses celld's internal tables (`_cf_KV`, `_cf_ALARM`, `_cf_METADATA`, …) plus CellB's
  own `_cf_LOG`, in the object's SQLite. Values are in V8 serialization format version 15,
  written by CellB's TypeScript V8 serializer on every host.
- **Logs** are LTX v3, as celld writes them, so a cell CellB wrote is one celld can continue.

## Every host keeps Cloudflare's guarantees inside a cell

The first SQL statement opens a transaction that commits when the current turn of the event loop
ends. An input gate keeps other events out while a handler's storage operations run, and an output
gate holds back a reply until the commit it depends on is durable. These guarantees hold in Node
and in browsers, with every kind of storage ([Ownership & durability](../ownership-and-durability.md)).

`ctx.storage.sql.exec()` is synchronous and returns rows at once, as on Cloudflare, because both
SQLite drivers (`node:sqlite`, and SQLite WASM on OPFS) are synchronous underneath. Alarms are kept
in the cell (`_cf_ALARM`) and published in celld's wake index on a fleet bucket.

## Class migrations apply once per tag, as on Cloudflare

`migrations` apply in order, and each tag once per project. CellB records the tags applied with the
project's data, in its own database `__cellb/migrations`, so a restart, a reload or a moved data
directory does not apply them again. As on Cloudflare, a tag already applied may leave the config,
except on a host whose cells live in a bucket: it opens CellB's own databases in memory, so it
applies every tag again from the config at each start, and says so in `unsupported`. There, keep
every migration that renames or deletes a class in the config.

- **`new_sqlite_classes` and `new_classes`** create classes. Both are SQLite-backed here.
- **`renamed_classes: [{ from, to }]`** keeps every object of `from`, with its storage, under `to`.
  Names reach the same ids as before. A class keeps the *storage name* it was created with through
  every rename: its cell keys (`<storage>/<id>`) and its namespace key derive from it, so nothing
  moves and the rename is atomic in every store. A class created later under a name whose storage
  is taken gets a fresh storage name, `<name>.<n>`, and starts empty.
- **`deleted_classes`** deletes the class's objects: their cells, and their alarms in CellB's alarm
  index. A binding to a deleted class is refused (reported in `unsupported`). Node deletes the
  class's files; a store that cannot (a browser's OPFS pool, a bucket) keeps them unreachable and
  says so in `unsupported`. A delete interrupted half-way resumes on the next start.
- **A migration that does not apply** (renaming or deleting a class that does not exist, renaming
  onto one that does) is reported in `unsupported`, and neither it nor the tags after it are
  applied or recorded.

A migration changes stored data and does not run backwards: going back to an earlier version of a
project after a rename or a delete needs the data as it was before the migration.

celld 0.6.3 refuses `renamed_classes` and `deleted_classes` at deploy, so these follow Cloudflare
and are checked by CellB's own tests (`test/p91-do-class-migrations.test.ts`), not against celld.
`transferred_classes` (between scripts) is not supported.

## Who owns a cell depends on where it runs

| Deployment | Owner |
|---|---|
| One process | the process |
| A browser origin | the shard worker holding the shard's Web Lock |
| A fleet bucket shared with celld | celld's ownership record (`own.json`) per cell |

## Where CellB differs from celld or workerd

- **Names starting with `_cf_` are refused more strictly**, for example a column `_cf_col` or
  `ALTER TABLE … RENAME TO _cf_t2`. A `_cf_` name inside a string literal or a comment is allowed.
  An object that avoids `_cf_` names sees no difference.
- **`ctx.exports.X({ props })` stubs and class handles can be stored**, as on workerd. One that came from another Worker reaches that Worker again. celld refuses to
  store them and cannot read them back.
- **Persistent stubs, as on workerd** (`allow_irrevocable_stub_storage`): `ctx.restore(params)`
  in an object with a `[restore](params)` method (`import { restore } from "cloudflare:workers"`)
  gives a stub that can be passed over RPC and stored. A call on it reaches what
  `[restore](params)` returns; a stub read back from storage restores again, waking the object.
  It is stored as the object's class, id and params, so celld cannot read it.
- **`ctx.exports.<Class>` is a namespace for every class a migration creates**, as on workerd:
  `ctx.exports.Notes.getByName("a")` works with no `durable_objects` binding, and a binding to the
  class reaches the same objects. Such a class gets no name in `env`. The `workers-module`
  scenario is judged against workerd.
- **The input lock holds timers and other requests' settlements, as on workerd**: sibling
  `blockConcurrencyWhile()` sections run in turn, a timer set outside the open sections fires once
  they end, and a `Promise.withResolvers()` promise the object made and another request settles
  (`handle_cross_request_promise_resolution`) settles once they end, in Node and in Chromium.
  Not `new Promise(executor)`'s own resolvers (Worker code's `Promise` stays the realm's), nor an
  object's `await` of another request's promise ([gaps](../gaps.md)).

## How it is checked

celld's `counter`, `rpc` and `alarm` examples and workerd's own Durable Object tests, on Node and in
Chromium. `e2e/p11f-celld-one-bucket.test.ts` moves cells from celld to CellB and back through one
bucket.

## What breaks

- **Renaming the project's `name` makes every object start empty.** Ids derive from the script
  name; the old cells stay in storage under their old keys.
- **`OwnershipRecordLostError`** means the cell's ownership record was lost on a fleet bucket
  ([Ownership & durability](../ownership-and-durability.md#what-breaks)).
- **`BrokenObjectError` ("Durable Object reset because …")** means a commit did not become durable,
  a constructor's `blockConcurrencyWhile()` rejected, or the lease was lost. The next call builds a
  fresh instance.
