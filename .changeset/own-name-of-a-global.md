---
"@statewalker/cellb": patch
---

`globalThis.fetch`, `self.Request` and the other Workers globals read through the global object are the globals in a module that declares the same name, as on workerd. Bundling replaced them by the bare name, so a module that exports its own `fetch()` and calls `globalThis.fetch()` called itself without end. In a browser it ran out of memory.
