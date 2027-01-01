---
"@statewalker/cellb": minor
---

A large project starts sooner on Node. `loadProject(dir, { prepared: "<folder>" })` keeps the project's bundle in a folder and takes it from there while the configuration, the modules and CellB are the same; `prepareProject(dir, { prepared })` makes it ahead, in a container image's build. The bytes of WebAssembly and data files a project imports stay beside its bundle instead of being written into its bundle as base64 (#720).
