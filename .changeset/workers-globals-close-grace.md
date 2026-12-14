---
"@statewalker/cellb": minor
---

The Workers globals are read through the global object too, as on workerd: `globalThis.WebSocketPair`, `self.Response`, and the others in a bundle are the substituted globals (#458). `loadProject` passes `closeGraceMs` to the project's runtime (#459). A Worker Loader keeps one isolate started ahead, so a new loaded Worker does not wait for one to boot (#460).
