---
"@statewalker/cellb": patch
---

A call on a stub over an `RpcTarget` (or a function) now runs in the Durable Object that sent it, as
workerd re-enters the I/O context a target was sent from: a target a Durable Object returns, or
passes as an argument, reads that object's SQL cursors whichever object calls it, instead of
failing with "Cannot perform I/O on behalf of a different Durable Object".
