---
"@statewalker/cellb": minor
---

`runtime.moves` moves chosen Durable Objects and Workflow instances from one running Node host to another, with their facets and alarms, while both hosts go on serving their other objects (`stop`, `receive`, `handOver`, `open`, and `cancel`, `takeBack`, `deleteCopy`). An object is active in one place at a time, and every step can be repeated after a restart (statewalker/statewalker-root#1218).
