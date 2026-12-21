---
"@statewalker/cellb": minor
---

In workerd's storage format the browser's OPFS pool is laid out as `workerd serve --data-dir` lays out its state directory, the same tree as a Node data directory (statewalker/cellb.dev#274): `<uniqueKey>/<id>.sqlite`, facets as `<id>.<n>.sqlite` numbered in `<id>.facets`, each namespace's alarms in its `metadata.sqlite` (`_cf_ALARM`), the bundled services' `d1/`, `kv/`, `queues/` directories. `exportCells()` and `importCells` carry those paths (`.facets` included), so `exportCellFiles` → `importCells` and `exportCells()` → `importCellFiles` give the same tree either way; `importCellFiles` takes workerd's `~` in a namespace's directory (`layout-Gone~1`). `ctx.facets.delete(name)` removes the facet's database and its facets' as workerd serve does, started or not, and keeps their numbers in `<id>.facets` (a data directory or an OPFS pool in workerd's format, no bucket).

Migration: on the first open of a pool in workerd's format, the databases it kept under flat names (`<Class>_<id>.sqlite`, facets `<Class>_<id>_facets_<segment>.sqlite`) move to their workerd paths, and the alarms of `__cellb_alarms.sqlite` (with the names kept in `_cf_METADATA`) into each namespace's `metadata.sqlite`; `__cellb_migrations.sqlite` goes. Celld's format keeps its flat names.

Rollback: export the pool's files (`exportCells()`) before upgrading; to go back, import them into a fresh pool with an older CellB. Pending alarms and facets moved into the layout are not read back by an older CellB.
