---
"@statewalker/cellb": patch
---

`cellb build` leaves the files `.assetsignore` lists out of the folder it writes, as `wrangler
deploy` does not upload them: a static host that serves the folder would have published them
(statewalker/cellb.dev#656).
