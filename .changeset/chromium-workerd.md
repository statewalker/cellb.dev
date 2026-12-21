---
"@statewalker/cellb": patch
---

In a browser without AsyncContext (Chromium), Durable Objects now answer as workerd serve (and as CellB in Node) where it matters to the workerd tests:
a SQL cursor used by another Durable Object's event is refused ("Cannot perform I/O on behalf of a different Durable Object") while that event runs synchronously, and a `scheduler.wait()` set in an event before `blockConcurrencyWhile()` waits for the section to end, while one set in the section's callback fires (`scheduler` of browser bundles and sites is now gated). A project on a site sees every name of `cloudflare:workers` (`restore`, `RpcStub`, `RpcPromise`, `RpcProperty`, `ServiceStub`, `Span`, `tracing`) through a namespace import too.
