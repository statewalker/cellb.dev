---
"@statewalker/cellb": minor
---

A `cellb build` folder's static assets now give the ETags `workerd serve` gives on the project's sources, wherever the folder is served from (statewalker/cellb.dev#274). `cellb build` records each asset's modification time in the sources, in ns, in `cellb.json` (`modified`: `{ "/index.html": "<ns>" }`), and `loadProject` of a built folder (over HTTP, from a FilesApi or from Node's disk) gives each asset that time rather than the copy's own; over HTTP, where a file has no time, the ETag was the SHA-256 of the bytes. The format stays `cellb-build/1`: the field is optional, and an earlier CellB ignores it. Folders built before keep their ETags (the SHA-256 of the bytes over HTTP, the copies' times on disk) until they are rebuilt. Nothing stored changes.
