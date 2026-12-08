---
"@statewalker/cellb": patch
---

A Python Worker (a `.py` main or the `python_workers` flag) is refused with a message that says CellB does not run Python Workers and that Python runs in a container class, instead of a bundler error. workerd runs them from config.capnp only.
