---
"@statewalker/cellb": patch
---

RPC within one runtime behaves more like workerd, so Cloudflare OS runs on CellB:

- **Callbacks and RpcTargets arrive as stubs.** A function or an `RpcTarget` passed in a call (Durable Object, service binding, `ctx.exports`), or returned from one, reaches the other side as a stub over it. The stub has `dup()` and `[Symbol.dispose]`, and its calls return promises.
- **capnweb recognises CellB's stubs.** Durable Object stubs and stubs of objects report `RpcStub.prototype`, which capnweb uses to pass a stub on to the browser.
- **Worker Loader traces name the call.** A Tail Worker's trace of an RPC call now has `event: { rpcMethod }`.

(#387)
