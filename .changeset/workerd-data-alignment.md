---
"@statewalker/cellb": patch
---

Stored data reads as on workerd, and the workerd-format bucket stays sound on Node:

- A backup, and a local copy reused as a session's opening snapshot, are the database file page for page, not a `VACUUM INTO` image. Before, later page frames replayed onto a rebuilt layout and corrupted the copy in the bucket.
- A failed compaction no longer fails a commit whose batch is already in the bucket.
- `sql.databaseSize` leaves out freelist pages, as workerd does.
- An INTEGER beyond 2^53 reads as a rounded number, as on workerd; before, it threw a `RangeError` on Node.
- Errors and DOMExceptions that workerd stores as host objects (enhanced error serialization) are read.
