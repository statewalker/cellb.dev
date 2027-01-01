---
"@statewalker/cellb": minor
---

`ctx.access`, as Cloudflare Access fills it on Cloudflare: a host option `access` says that a real Access team stands in front (`{ team, aud }`, or `cellb serve --access-team --access-aud`), and then each request needs Access's JWT, checked by CellB, or gets a 403; or that the visitor is the one `access.dev` invents (`"dev"`), as `wrangler dev` does. Without the option nothing changes, except a warning about an `access.dev` block.

`startProjectShards` on Node drops CellB's own control headers (`x-cellb*`) from the requests given to its `fetch`: a client could address objects and entrypoints directly with them.
