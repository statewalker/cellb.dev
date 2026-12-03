---
"@statewalker/cellb": minor
---

workerd's own globals in the realm that runs a project (statewalker/cellb.dev#282):
- `FixedLengthStream`;
- `crypto.DigestStream` (the SHA family);
- `Cloudflare.compatibilityFlags`, per realm;
- `IdentityTransformStream`, everywhere and not only for Miniflare's code.

A `cloudflare:sockets` module also lets code that imports it load; its `connect()` throws, since CellB opens no raw sockets.

The runner of the vendored workerd tests now runs them only for its own requests, so a test that calls its own default `fetch` reaches it.
