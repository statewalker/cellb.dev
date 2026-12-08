---
"@statewalker/cellb": minor
---

Gaps found running Cloudflare OS on CellB:

- **`cloudflare:workers` exports `RpcStub`, `RpcPromise`, `RpcProperty`, `ServiceStub`, `restore` and `tracing`** (#385), on Node and in browser bundles. capnweb reads the stub classes from there to pass the runtime's stubs, a Durable Object stub included, through a session. `tracing` runs spans that record nothing.
- **`ctx.exports.<Class>` is a namespace for every class a migration creates** (#386), with or without a `durable_objects` binding, as on workerd. A binding to the class reaches the same objects, and an unbound class gets no name in `env`.
- **`version_metadata` is supported** (#388): each load gets a new version id and its load time. `allow_irrevocable_stub_storage` and `global_fetch_strictly_public` are accepted. The second is not enforced, so `fetch` still reaches private addresses, as in local development. Browser Run (`browser`) is still reported unsupported.
