---
"@statewalker/cellb": minor
---

More compatibility flags behave as workerd 1.20261217.1's, by date and by flag
(statewalker/cellb.dev#274):

- `web_socket_auto_reply_to_close` (on from compatibility date 2026-04-07): a WebSocketPair end
  replies to a close frame by itself and is CLOSED in its `close` event; without the flag (an
  earlier date, or `web_socket_manual_reply_to_close`) it is half-open as workerd's: CLOSING in
  its `close` event, still able to `send()`, and its own `close()` is the reply.
  `accept({ allowHalfOpen })` takes any value by its truthiness, as JSG does (only `undefined`
  leaves the flag to decide). A hibernatable socket (`ctx.acceptWebSocket()`) no longer replies
  by itself, whatever the date, as workerd's: `webSocketClose()` sees it CLOSING, and its
  `close()` is the reply (partyserver and the Agents SDK make it); a handler that does not
  close leaves the client waiting, as on workerd.
- `udp_ingress` (on from 2026-12-16): `connect()`'s socket is workerd's `Socket`, its members on
  its prototype, and gives `protocol` ("tcp") from that date or with the flag, none before it or
  with `no_udp_ingress`. `udp_ingress` and `no_udp_ingress` are no longer reported as flags
  CellB does not honour.
- `no_global_importscripts` (on from 2024-03-04): Worker code has no `importScripts` in a browser
  either (a browser worker's own is no longer Worker code's), and without the flag (an earlier
  date, or `global_importscripts`) it has workerd's, which throws "Failed to execute
  'importScripts' on 'WorkerGlobalScope': the method is not implemented.", on every host.

Nothing stored changes.
