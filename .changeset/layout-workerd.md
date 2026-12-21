---
"@statewalker/cellb": minor
---

More of workerd's data-directory layout in workerd's storage format (statewalker/cellb.dev#274), each compared with a real `workerd serve` run:

- Cron Triggers run on workerd's own cron service (its `cron.js`, vendored unchanged): each Worker's schedule is a `Schedule` object in `cron/Schedule/`, its alarm in that namespace's `metadata.sqlite`, byte for byte as `workerd serve` keeps it, and each runtime continues the other's schedule. Its retries are workerd's (2 s, doubling, at most six). Node and OPFS.
- Facets of a Worker Loader's class run in the root's format and are numbered in the root's `<id>.facets` with their own facets; `ctx.facets.delete` removes their files, their facets' with them, as for facets of the project's own classes.
- A class deleted by a migration keeps its directory as it was (as `workerd serve` keeps it); none is made for a class that never stored anything.
- `joinFragmentShards({ format: "workerd" })` lays each shard's OPFS pool out as workerd's data directory. A fragment's `exportData()` carries the layout's paths and one `metadata.sqlite` per namespace with every shard's alarm rows; `importData()` gives each shard only its own objects' rows.
- A node of workerd's cluster (`workerdBucket`) keeps its objects in `<data>/do/<uniqueKey>/`, marked `.cluster`, as `workerd serve --cluster-addr` does.

Migration, on the first start in workerd's format:

- `__cellb_cron.sqlite` moves into the schedule's object: its last fired occurrence becomes the schedule's `fired`, an occurrence missed since then runs once, and the file is removed.
- A loaded code's facet database that CellB 0.29 kept in celld's tables is converted to workerd's tables on its first open (KV rows and the alarm kept; celld's internal tables dropped), in one transaction.
- A cluster node's earlier local copies in `<data>/<uniqueKey>/` are no longer read: each object is restored from the bucket into `do/<uniqueKey>/` on its first open. The old directories can be deleted.

Rollback: back up the data directory (or export the pool) before upgrading. An older CellB ignores `cron/` and starts its cron state afresh (an occurrence may run twice, or be missed, around the switch). It reads a converted facet database as empty: copy it back from the backup. Before taking a cluster node back to an older CellB, delete `<data>/__cellb-copies.sqlite`, so that the older one restores every object from the bucket rather than keep a stale copy from `<data>/<uniqueKey>/`.
