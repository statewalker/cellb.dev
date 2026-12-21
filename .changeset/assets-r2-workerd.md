---
"@statewalker/cellb": minor
---

Static assets answer as `workerd serve` does: the asset server is now a port of workerd's own router (`src/rust/assets-router`). A `Range` request gets the whole file with status 200 and no `Cache-Control`; a method other than GET and HEAD on an asset is a 405; a miss is a 404 with an empty body (also through `env.ASSETS`, which now ignores `run_worker_first`); `_headers` rules apply to redirects, 404s and 405s too and can unset a header (`! name`); with `run_worker_first` rules, `not_found_handling` answers before the Worker; `.assetsignore` is supported (it used to stop the project from loading), as are `base_path`, `run_worker_first` exceptions (`!/…`, with workerd's startup errors), weak `If-None-Match`, workerd's Content-Types (`.md` is `text/markdown; charset=utf-8`) and the compatibility flags `assets_navigation_prefers_asset_serving` / `assets_navigation_has_no_effect`. Nothing stored changes.
