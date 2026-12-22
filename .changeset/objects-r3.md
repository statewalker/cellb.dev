---
"@statewalker/cellb": minor
---

A Worker's `env` holds its own bindings and vars only, in the order `workerd serve` gives them (by name, every kind together): CellB's internal `MINIFLARE_BLOBS` and `__CELLS_D1_OBJECTS` are no longer in it.
