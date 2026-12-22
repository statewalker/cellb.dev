---
"@statewalker/cellb": minor
---

Static assets answer as `workerd serve` does in three more places. The warnings about bad `_redirects` and `_headers` lines go to the host's log, as `service <name>-assets: <warning>` (workerd serve's `service_warning`), not to `console.warn`, where a Worker's logs (and a test's log capture) took them: a new `log` host option (`ProjectHost.log`, `loadProject`'s, `browserProjectRuntime`'s) receives them, by default stderr on Node and `console.warn` in a browser. A page's request through the ServiceWorker now carries its `mode` and `destination` to the Worker as the `Sec-Fetch-Mode`/`Sec-Fetch-Dest` a browser sends on the wire (control headers `x-cellb-sec-fetch-mode`/`-dest` between the ServiceWorker and the tab), so `not_found_handling` answers a browser navigation as on workerd serve. `/cdn-cgi/` stays an ordinary path and no Miniflare debug header is sent, as workerd serve (the `assets-routing` scenario records both). Nothing stored changes.
