---
"@statewalker/cellb": minor
---

Three more details answer as `workerd serve` 1.20261217.1:

- A `WebSocketPair` end refuses `close()` before `accept()` with workerd's TypeError (after
  checking the code and reason), and the close-code and reason refusals use workerd's wording
  (`Invalid WebSocket close code: 1005.`).
- `WorkflowEntrypoint`'s constructor takes only an ExecutionContext (a handler's or an
  entrypoint's `ctx`) and an object, and refuses anything else with workerd's TypeError.
- `request.cf.clientIp` is the connecting peer's socket address with its port
  (`127.0.0.1:52144`, `[::1]:52144`) under `cellb serve`, as workerd serve gives it; the new
  `withClientAddress(request, { address, port, family })` sets it for a server of your own. A
  request with no peer (in-process, in a browser) gets `127.0.0.1:0` instead of `127.0.0.1`.

Nothing stored changes.
