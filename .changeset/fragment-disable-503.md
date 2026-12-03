---
"@statewalker/cellb": patch
---

Browser fragment host: once `disable(id)` resolves, a request to the fragment answers 503, never a shard's 404 (statewalker/cellb.dev#362). `disable` lets the shards go only after the ServiceWorker acknowledged the table (it sends it again, and fails after 15 s, keeping the fragment running); a shard answers 503 for a fragment it unloaded on a disable; a restarted router with no table yet waits for the tabs' tables, and answers 503 rather than dispatching.
