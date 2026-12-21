---
"@statewalker/cellb": minor
---

What crosses a Worker boundary is now `workerd serve`'s (statewalker/cellb.dev#274):

- A response without a status text leaves with workerd's reason phrase: the status line reads `404 Not Found`, `299 Successful` or `599 Server Error` (workerd's phrase for a status it knows, else the status's class), where Node wrote `unknown` for a status it does not know; one set to "" is sent empty (`HTTP/1.1 404 `). A caller across a Worker boundary (`ctx.exports`, a service binding, a Durable Object's stub, the Worker Loader, `env.ASSETS.fetch()`) reads that phrase as `statusText`, the request's URL as `url`, and no `cf`. A Request or Response passed over RPC keeps its status text (an empty one too) and loses its URL, as on workerd.
- `ctx.exports.default` is the default export's entrypoint (an object with methods, or a `WorkerEntrypoint` class), first in `ctx.exports`, which lists the exports in workerd's order; a loaded Worker's too, whose plain-object entrypoints now get `ctx.exports`. RPC to a plain object's methods is checked as workerd checks it: a method takes `(arg, env, ctx)` and exactly one argument from the caller, own properties only, and `fetch`, `alarm`, `connect`, the `webSocket*` handlers, `dup` and `constructor` are refused, with workerd's messages.
- Worker code cannot change the headers of an incoming request (a fetch handler's, a Durable Object's, an entrypoint's) or of a response it received (from `fetch()`, a stub, an entrypoint, the assets binding, `Response.redirect()`): `set()`, `append()` and `delete()` throw `TypeError: Can't modify immutable headers.`, also on a `clone()`. Copies (`new Request(req)`, `new Response(body, res)`, `new Headers(h)`) can be changed, and so can `Response.error()`'s headers, as on workerd.

Nothing stored changes.
