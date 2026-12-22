---
"@statewalker/cellb": minor
---

A Cache API match of a body stored compressed (`Content-Encoding: gzip` or `br`) goes out of `cellb serve` as it was stored, with its `Content-Length`, as `workerd serve` sends it, where it was decoded and compressed again, chunked (statewalker/cellb.dev#607). Worker code still reads it decoded. Nothing stored changes.
