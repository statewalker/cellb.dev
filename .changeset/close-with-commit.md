---
"@statewalker/cellb": patch
---

A runtime that closes while an object is still writing (past the grace period) no longer ends the process: the commit scheduled after the object's turn found the database closed and threw an uncaught `ObjectClosedError`. The call whose writes were not committed now always fails; it could end as if they were saved.
