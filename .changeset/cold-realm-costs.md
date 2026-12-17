---
"@statewalker/cellb": patch
---

A fresh realm starts faster (statewalker/cellb.dev#483): an isolate no longer parses a loaded module with acorn when its text cannot call `import()` (acorn's first use cost each new isolate tens of ms), and an asset's ETag is its SHA-256 from WebCrypto (noble's JS only where there is no `crypto.subtle`), which took a tab's new shard 40–50 ms for an app's bundle. `createAssets(…).route` now answers a promise.
