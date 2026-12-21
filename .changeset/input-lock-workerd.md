---
"@statewalker/cellb": minor
---

Durable Objects: the input lock now holds what workerd's holds. A `setTimeout()`/`setInterval()` callback set outside an object's open `blockConcurrencyWhile()` sections fires once they have ended, as `scheduler.wait()` already did (statewalker/cellb.dev#518); a held interval is one tick and `clearTimeout()` drops a held callback. With `handle_cross_request_promise_resolution` (on from 2024-10-14), a `Promise.withResolvers()` promise an object made and another request settles settles once the object's open sections end (`wd-actor-cross-context-promise` now answers as workerd serve, statewalker/cellb.dev#339; a native promise's own resolvers still settle at once). In Chromium, which has no async context, sibling sections now run one after another and timers are held too (statewalker/cellb.dev#346), told apart through the `node:async_hooks` polyfill's frames and V8's async stack traces. Nothing stored changes.
