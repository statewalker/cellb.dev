---
"@statewalker/cellb": patch
---

`migrations[].deleted_classes` in `wrangler.jsonc` is reported in `createProjectRuntime(...).unsupported` instead of being silently ignored: CellB keeps the class's objects and storage, where Cloudflare deletes them.
