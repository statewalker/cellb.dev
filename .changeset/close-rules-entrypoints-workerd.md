---
"@statewalker/cellb": minor
---

WebSocket `close()` answers as `workerd serve` by the project's compatibility flags: without
`pedantic_wpt` an end takes the codes 1000–4999 but 1004–1006 and 1015 (with it, only 1000 and
3000–4999), the 123-byte reason limit follows `websocket_close_reason_byte_limit` (on from
compatibility date 2026-03-03; `no_websocket_close_reason_byte_limit` turns it off, and
`non_pedantic_wpt` turns `pedantic_wpt` off), and a reason without a code is refused with
workerd's message. Nothing stored changes.

The constructors of `WorkerEntrypoint`, `DurableObject` and `WorkflowEntrypoint` check their
arguments as workerd's JSG does: called without `new` they throw JSG's TypeError, `ctx` must be
an object (`WorkerEntrypoint`), a DurableObjectState (`DurableObject`, named
`DurableObjectBase`) or an ExecutionContext (`WorkflowEntrypoint`), and `env` an object or a
function. Every DurableObjectState the runtime makes is branded as one.
