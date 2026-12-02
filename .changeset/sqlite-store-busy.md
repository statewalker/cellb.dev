---
"@statewalker/cellb": patch
---

`sqliteObjectStore` (celld dev's local bucket) sets its busy timeout before its first statement, so opening the bucket while `celld dev` writes to it waits for the lock instead of failing with `database is locked` (statewalker/cellb.dev#295).
