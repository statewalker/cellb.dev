---
"@statewalker/cellb": minor
---

A Worker's `env` holds its own bindings and vars only, in the order `workerd serve` gives them (by name, every kind together): CellB's internal `MINIFLARE_BLOBS` and `__CELLS_D1_OBJECTS` are no longer in it.

Bindings read as workerd's: `Object.prototype.toString` and `constructor.name` of a KV namespace, a queue producer, an R2 bucket, a Durable Object namespace, its stubs and its ids give workerd's type names (`KvNamespace`, `WorkerQueue`, `R2Bucket`, `DurableObjectNamespace`, `DurableObject`, `DurableObjectId`), also in a site's minified build. An R2 bucket's methods are on its prototype (it has no own properties); a stub's own keys are `name` then `id`, an id's `jurisdiction` then `name`, all read-only; a Durable Object's stub is a `ServiceStub` (workerd's `Fetcher`, which is now its name) and no longer has `RpcStub.prototype`, as on workerd, and capnweb still passes it on.

A Durable Object that resets fails as on workerd: when its `blockConcurrencyWhile()` callback or its constructor throws, or its code calls `ctx.abort(reason)`, every call in flight or queued fails at once with that error (in the project's error serialization mode, marked `durableObjectReset: true`, `remote` only for a `fetch()` that reached the object, without `durableObjectId`), even one whose method caught the failure; `ctx.abort()` gives an `Error` of the reason as a string, or `Application called abort() to reset Durable Object.`. A stub whose call reached the reset instance keeps failing with that error, and a new stub reaches a fresh instance. A storage failure's `BrokenObjectError` is marked `durableObjectReset` too, and its stub stays broken the same way.
