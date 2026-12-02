---
"@statewalker/cellb": minor
---

`hostDescription()`: a JSON document of what a CellB host supports, for the fragment platform's `/.well-known/host.json` (statewalker/cellb.dev#198, docs/host-description.md). It lists the binding kinds supported or not (with what a host-dependent one requires), the compatibility flags CellB acts on, the version, and limits (a browser's storage quota). `createProjectRuntime` fills `unsupported` from the same table (`bindingSupport()`), so the two never disagree. It now also lists configured binding kinds CellB does not provide (`hyperdrive`, `vectorize`, `browser`, `send_email`, …), which were silently ignored before.
