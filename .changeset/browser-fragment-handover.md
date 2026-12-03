---
"@statewalker/cellb": minor
---

The browser fragment host (`joinFragmentShards`) gets the hand-over Node's fragment host has: `exportData(id, { handOver })` reads a disabled fragment's cells from every shard's pool, `importData(id, files, { overwrite })` writes them into the shards that own them, and a handed-over fragment runs in no tab, now or after a reload, until `reactivate(id)` or `remove(id, { withData: true })`.
