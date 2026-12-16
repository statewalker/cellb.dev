---
"@statewalker/cellb": minor
---

`ctx.container` can start from an app image (statewalker/statewalker-root#817): `ContainerSpec` gains `image`, the commit id of an image whose layers are git commits, and `cellb.containers.<class>` takes `image` (with `packages` now optional). An engine that knows images (`imageContainerEngine` in `@statewalker/cellb-containers`) mounts the image's files read-only at its `mountPath` and starts its `entrypoint` followed by its `cmd`; the others refuse a spec with an `image`.
