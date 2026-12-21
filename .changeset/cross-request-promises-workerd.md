---
"@statewalker/cellb": minor
---

Durable Objects: with `handle_cross_request_promise_resolution` (on from 2024-10-14), a `Promise.withResolvers()` promise an object made and another request (a Worker's event, another object's) settles now waits for the object's open `blockConcurrencyWhile()` sections in Chromium too, where stateless Worker events are now marked as object events are (statewalker/cellb.dev#339); `wd-actor-cross-context-promise` and the new `do-cross-request-promises` scenario answer as workerd serve in Node and in Chromium. Without the flag, browser bundles no longer hold them. `new Promise(executor)`'s own resolvers still settle at once: Worker code's `Promise` stays the realm's, whose identity code relies on. In-browser sites now get the gated timers bundles get (statewalker/cellb.dev#518). Nothing stored changes.
