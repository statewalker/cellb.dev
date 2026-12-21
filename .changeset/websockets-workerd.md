---
"@statewalker/cellb": minor
---

WebSockets answer as `workerd serve` does. A `WebSocketPair` end throws a TypeError on `send()`
before `accept()`; `send(Blob)` sends the Blob's bytes as a binary message, counted in
`bufferedAmount` and kept in order with the other sends; `onopen`, `onmessage`, `onclose` and
`onerror` are event handlers (`null` by default, kept at their first place among the listeners);
`accept({ allowHalfOpen: true })` leaves an end CLOSING after the peer's close until it replies.
`new WebSocket(url)` keeps `binaryType` to exactly `"blob"` or `"arraybuffer"` and throws
workerd's TypeError on `send()` while CONNECTING (InvalidStateError with `pedantic_wpt`), and the
`CloseEvent` global is workerd's (a USVString `reason`; Node gets one). A stub's `fetch()`
answered with a WebSocket to a request without `Upgrade: websocket` rejects with workerd's
TypeError. Nothing stored changes.
