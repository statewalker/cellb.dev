---
"@statewalker/cellb": patch
---

The S3 object store asks fetch for `cache: "no-store"` (except on Workers): a browser could answer a GET of a record it had just read (an object's `own.json`) from its HTTP cache, so a node in a browser saw a stale owner and refused its own commit.
