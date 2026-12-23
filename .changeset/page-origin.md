---
"@statewalker/cellb": patch
---

A page's request through the ServiceWorker reaches the Worker with the `Origin`, `Referer` and
`Sec-Fetch-Site` a browser sends on the wire, and a page's WebSocket with its `Origin`. Workers that
refuse cross-site writes refused their own page's (statewalker/cellb.dev#654). A form another site
posts keeps that site's `Origin`.
