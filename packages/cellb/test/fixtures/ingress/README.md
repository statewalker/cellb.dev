# Client routing fixtures (statewalker/cellb.dev#447)

The same three Workers run on real workerd (`test/workerd-fragments.ts` writes a `.capnp` from
these wrangler configs) and on CellB's fragment host (Node, Bun, browser) with `ingress: "front"`.
All routing is in this client code; the engine adds no URL prefix and strips none.

- `front`: the ingress. `<BASE>runtimes/…` goes to `kernel`, `<BASE>fragments/notes/…` to `notes`,
  through service bindings, with the request unchanged.
- `kernel`: reads `<user>/<name>` from `<BASE>runtimes/<user>/<name>/…` and sends the request to
  `APP_RUNTIME.getByName("<user>/<name>")`. Malformed names answer 404 here, in client code.
- `notes`: a fragment with an object of its own.
