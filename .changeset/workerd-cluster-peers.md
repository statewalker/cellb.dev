---
"@statewalker/cellb": minor
---

CellB nodes join workerd clusters: `workerdPeers` and `startWorkerdClusterPort` (from `@statewalker/cellb/node`) speak workerd's cluster port (a CONNECT with the cluster key's MAC, then Cap'n Proto RPC), so live CellB and `workerd serve` nodes reach each other's Durable Objects (fetch, WebSockets, stub calls); `workerdBucket` keeps workerd's alarm index and names facet lanes as workerd does; `cellb serve --format workerd` runs a node of a workerd cluster.
