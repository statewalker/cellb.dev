---
"@statewalker/cellb": minor
---

`ctx.container` gets Cloudflare's outbound intercepts: `interceptOutboundHttp(addr, fetcher)`, `interceptAllOutboundHttp(fetcher)` and `interceptOutboundHttps(addr, fetcher)`. The container engine port carries them, as `ContainerSpec.intercepts` and `ContainerHandle.intercept()`. A container whose engine cannot intercept fails to start while intercepts are registered, instead of running unfenced. The engines are in `@statewalker/cellb-containers` (statewalker/cellb.dev#239).
