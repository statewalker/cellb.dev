---
"@statewalker/cellb": patch
---

More of workerd's RPC behaviour within one runtime, found by running Cloudflare OS's frontend on CellB:

- **Stubs of other RPC systems keep their own dup.** A stub over another RPC system's stub (capnweb's: a callable RpcTarget with its own `dup()` and `[Symbol.dispose]`) takes a dup of it when the callee calls `dup()`. That dup is disposed with the stub's last handle, as on workerd since `rpc_params_dup_stubs`, so the caller can dispose its copy once the call returns.
- **Methods are called through `Reflect.apply`.** A method called through a stub no longer uses its `apply` property. A capnweb stub's method reads `apply` as a remote property.
- **Callable RpcTargets report `RpcStub.prototype`.** A stub of a callable RpcTarget (capnweb's stubs are callable) now has workerd's `RpcStub.prototype`, as other stubs of objects do.

(#387 follow-up)
