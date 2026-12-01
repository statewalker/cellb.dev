---
"@statewalker/cellb": minor
---

`workerdBucket` keeps no copy of the cells' databases in memory (commits ship their pages, snapshots come from the runtime's images or the bucket's files), and with `localCopies` a node keeps its own SQLite copy of an object it released cleanly instead of restoring it from the bucket, when nobody wrote since (as workerd does for objects it held). Browser cells run in the persistent OPFS pool with an `idb` bucket too. `CellBackup.load` may answer `"keep"`.
