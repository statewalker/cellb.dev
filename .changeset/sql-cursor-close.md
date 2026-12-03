---
"@statewalker/cellb": patch
---

`SqlStorageCursor` gains `close()` and `[Symbol.dispose]()`. A cursor that has started stepping and is neither read to the end nor closed holds its statement open, as in workerd and celld: a `DROP TABLE` or `DROP INDEX` meanwhile fails with `SQL error: step SQL cursor: database table is locked`.
