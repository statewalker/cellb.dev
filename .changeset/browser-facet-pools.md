---
"@statewalker/cellb": minor
---

In a browser, a facet of loaded code keeps its data when its code changes (statewalker/cellb.dev#646), as on workerd and on Node. Its OPFS pool was named after the loaded Worker's id, so a class from another `LOADER.get(id)` started on empty storage. Each such facet now has a pool of its own, named by the facet (`<pool>-ISO-facet.<digest>`), with the facets beneath it; the isolate it leaves gives the pool back before the next one opens it. `sahpoolOpener`'s `release()` now returns a promise that settles once the pool's files are given back, and `exportFiles()` takes a filter.

Migration: automatic. A facet with no pool of its own yet copies what the pool of the id now loaded holds of it, with the facets beneath, and leaves that pool as it was. Data that only the pool of an earlier id holds stays there, unread, as before. Rollback: an older CellB reads the former pools, as they were at the upgrade.
