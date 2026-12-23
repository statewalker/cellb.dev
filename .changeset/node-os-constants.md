---
"@statewalker/cellb": patch
---

`node:os` in a browser bundle has every export workerd's has: `constants` (Linux's values),
`availableParallelism`, `getPriority`, `setPriority`, `machine`, `userInfo` and `version`. A Worker
that imported one by name did not build (statewalker/cellb.dev#652).
