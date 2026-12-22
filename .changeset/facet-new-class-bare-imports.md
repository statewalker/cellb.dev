---
"@statewalker/cellb": patch
---

A facet aborted with `ctx.facets.abort()` and asked for again with a new class now runs the new class over the same storage, as workerd does, for local and isolated (loaded) classes alike; stubs from before the abort fail. In the browser, a loaded worker's module that imports a bare specifier (`@scope/pkg`, or `part.js` from a sibling module) now links to the module of that name in its modules map.
