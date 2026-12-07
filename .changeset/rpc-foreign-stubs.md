---
"@statewalker/cellb": patch
---

More of workerd's RPC behaviour within one runtime, found by running Cloudflare OS's frontend on CellB:

- **Stubs of other RPC systems are dup'd.** A stub of another RPC system (capnweb's), passed over RPC, is held by the callee's stub through its own `dup()`, as on workerd since `rpc_params_dup_stubs`. The caller can dispose its copy once the call returns.
- **Methods are called through `Reflect.apply`.** A method called through a stub no longer uses its `apply` property. A capnweb stub's method reads `apply` as a remote property.
- **Callable RpcTargets report `RpcStub.prototype`.** A stub of a callable RpcTarget (capnweb's stubs are callable) now has workerd's `RpcStub.prototype`, as other stubs of objects do.

(#387 follow-up)
