---
"@statewalker/cellb": patch
---

An `RpcTarget` returned by a JS-RPC call reaches the caller as a stub over it, as on workerd, with `dup()` and `[Symbol.dispose]()`. Before, the caller got the object itself (statewalker/cellb.dev#282).
