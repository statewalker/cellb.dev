---
"@statewalker/cellb": minor
---

A second storage format: workerd's. `format: "workerd"` (on `createCellRuntime`, `loadProject`, a browser `bucket`) gives objects workerd's ids and in-database tables, and `workerdBucket(store)` keeps them in workerd's cluster layout (snapshots and per-commit batches of SQLite pages, gzipped Cap'n Proto) on S3, OPFS, IndexedDB or memory, so CellB and `workerd serve` instances share one bucket. celld's format stays the default. See docs/workerd-format.md.
