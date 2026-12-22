# workerd's RPC schemas

The Cap'n Proto schemas CellB speaks to workerd's cluster peers with (statewalker/cellb.dev#270),
copied unchanged:

- `workerd/io/*.capnp`: cloudflare/workerd@12d79f4236ce9115700f348e7fb9dbd31246c6fc (v1.20261217.1)
  `src/workerd/io/` (Apache-2.0).
- `capnp/**/*.capnp`: capnproto/capnproto@60def0ae3588a48659d2231534a61de188b88118
  `c++/src/capnp/` (MIT), the commit workerd builds with (`build/deps/gen/deps.MODULE.bazel`).

`scripts/gen-workerd-capnp.mjs` compiles them to `src/workerd-peer/schema/` with capnp-es; it
needs the `capnp` compiler (`apt install capnproto`). Copy newer schemas here and run it again
when workerd changes them.
