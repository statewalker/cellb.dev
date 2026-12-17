---
"@statewalker/cellb": minor
---

`ctx.container.start({ capabilities: { files, fetch, rpc } })` takes the light container's capabilities (statewalker/statewalker-root#424): `files` as FilesApi mounts (the engine port's new `ContainerSpec.volumes`, mounted by engines that say so with `ContainerEngine.volumes`), `fetch` as the intercepts of all HTTP and HTTPS, `rpc` as services called at one intercepted hostname (`CAPABILITIES_HOST`, `capabilities.internal`). Without `fetch` there is no network, and `enableInternet` is refused with capabilities. Outside Cloudflare's API: `ctx.container.capabilities` lists what the engine can map.
