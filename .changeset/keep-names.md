---
"@statewalker/cellb": patch
---

`cellb build` and the bundle compiler read wrangler's `keep_names` (`bundleWorkerForBrowser`:
`keepNames`). With `false`, a function whose source the Worker sends to a page no longer calls a
`__name` helper the page does not have (statewalker/cellb.dev#653).
