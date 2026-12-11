---
"@statewalker/cellb": patch
---

Facets of Worker Loader classes keep their data across restarts on Node and Bun (#438). With a data directory (`loadProject(dir, { data })`, `createFragmentHost({ data })`, a sharded project's `data`), the isolate stores each loaded facet's SQLite there, named by the parent's facet key as the project's own facets are (`<Class>_<id>_facets_<segment>.sqlite`). Before, these files were temporary and were lost when the process restarted. A `deleted_classes` migration now also deletes the facet files of the deleted class's objects, and closing a project on Node waits until the threads of its loaded Workers have ended.
