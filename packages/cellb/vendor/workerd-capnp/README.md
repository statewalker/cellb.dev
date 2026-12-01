# workerd's RPC schemas

The Cap'n Proto schemas CellB speaks to workerd's cluster peers with (statewalker/cellb.dev#270),
copied unchanged:

- `workerd/io/*.capnp`: cloudflare/workerd@8035f89db59cc678e73b83fb547b8294e4cc204d `src/workerd/io/` (Apache-2.0).
- `capnp/**/*.capnp`: capnproto/capnproto@c5f033db867be7849654b1171c625dc84937377a
  `c++/src/capnp/` (MIT), the commit workerd builds with (`build/deps/gen/deps.MODULE.bazel`).

`scripts/gen-workerd-capnp.mjs` compiles them to `src/workerd-peer/schema/` with capnp-es; it
needs the `capnp` compiler (`apt install capnproto`). Copy newer schemas here and run it again
when workerd changes them.
