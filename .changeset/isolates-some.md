---
"@statewalker/cellb": minor
---

`browserProjectRuntime({ isolateScript, isolates: (id) => boolean })` chooses which loaded Workers get a Dedicated Worker; the others stay in the host's realm, the data of their facets with them. A browser host that ran without `isolateScript` can isolate the code it does not trust to yield, and keep what its own loaded code stored (#700).
