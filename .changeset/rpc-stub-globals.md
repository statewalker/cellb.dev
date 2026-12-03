---
"@statewalker/cellb": minor
---

workerd's RPC globals in the realm that runs a project (statewalker/cellb.dev#282):
- **`new RpcStub(target)`** wraps an `RpcTarget`, a plain object, a function or a Proxy. Calls return RpcPromises, `dup()` gives another handle, and `[Symbol.dispose]()` releases a handle; later calls on it reject with "RPC stub used after being disposed." The target's own dispose runs once the last handle is released.
- **`instanceof`:** `RpcStub`, `RpcPromise`, `RpcProperty` and `ServiceStub` answer it for CellB's own stubs, their calls, their methods and service bindings.

Within one realm, passing an RpcStub in a call does not yet move its ownership (docs/gaps.md).
