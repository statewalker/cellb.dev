---
"@statewalker/cellb": patch
---

On Node, a loaded Worker (Worker Loader) whose thread runs out of memory, or ends in any other way, no longer ends the whole process: its calls in flight reject, where they were never answered, and the next `get()` of its id loads it again. A facet of one of its classes starts again at the next `ctx.facets.get()`, over the same database; before, it failed until it was aborted. V8 can still abort the process when a thread runs out of memory, before Node ends the thread (docs/gaps.md). The same recovery holds after `abortIsolate()` and `dispose()`, and in a browser when the Dedicated Worker cannot start.
