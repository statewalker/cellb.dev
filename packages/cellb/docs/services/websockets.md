# WebSockets

A Worker or a Durable Object accepts a WebSocket with `WebSocketPair` and a `101` response; a
Durable Object can accept it as hibernatable (`ctx.acceptWebSocket()`) and receive frames in
`webSocketMessage()`. Worker code can also open client sockets with `new WebSocket(url)`.

```jsonc
{
  "name": "wsecho",
  "main": "index.js",
  "compatibility_date": "2026-01-01",
  "durable_objects": { "bindings": [{ "name": "W", "class_name": "W" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["W"] }]
}
```

```js
export class W {
  constructor(state, env) {
    this.state = state;
  }
  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("websocket upgrade required", { status: 426 });
    }
    const pair = new WebSocketPair();
    const server = pair[0];
    this.state.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: pair[1] });
  }
  async webSocketMessage(ws, msg) {
    let count = (await this.state.storage.get("count")) ?? 0;
    count++;
    await this.state.storage.put("count", count);
    ws.send(JSON.stringify({ echo: msg, count }));
  }
}
export default {
  async fetch(request, env) {
    return env.W.get(env.W.idFromName("w")).fetch(request);
  },
};
```

This is celld's `wsecho` example ([conformance/celld-examples/wsecho](../../conformance/celld-examples/wsecho/index.js)), copied
unchanged and run by the conformance suite on Node and in Chromium.

## In a browser, a WebSocket is a MessagePort

A ServiceWorker cannot intercept WebSockets, so in a browser, pages and objects get a `WebSocket`
class whose frames travel over MessagePorts. The `WebSocket` global that Worker code sees is
workerd's version, built on top of the host's class. Its prototype carries `serializeAttachment` and
`deserializeAttachment`, which partyserver and the Agents SDK use.

## Where CellB matches workerd or celld

- The ends of a `WebSocketPair` answer as workerd's, judged by recordings of `workerd serve`:
  - `send()` before `accept()` throws a TypeError (celld queues the frame instead), and so does
    `close()`, once its code and reason passed their checks;
  - `send(Blob)` sends the Blob's bytes as a binary message, counted in `bufferedAmount` at once
    and sent in order with the sends around it;
  - `onopen`, `onmessage`, `onclose` and `onerror` are event handlers: `null` by default, `null`
    when given a non-object, and the handler runs where it was first set among the listeners;
  - `accept({ allowHalfOpen: true })` does not reply to the peer's close: the end stays CLOSING
    after its `close` event until its own `close()` (otherwise the reply is automatic, as with
    `web_socket_auto_reply_to_close`);
  - a `message` listener that throws fails its end, as workerd's read loop does: an `error`
    event carries the exception (`Uncaught Error: …`), the end is CLOSED without a `close`
    event, the peer's end closes with 1006 (`WebSocket disconnected without sending Close
    frame.`, not clean), and later `send()`s on either end are dropped but counted in
    `bufferedAmount`. Under `spec_compliant_dispatch_exceptions` (on from 2026-09-15) the other
    listeners still get the message and a `close` listener's exception is only reported;
    without it the first exception ends the dispatch, and one from a `close` listener is
    followed by an `error` event.
- A stub's `fetch()` answered with a WebSocket to a request without `Upgrade: websocket` rejects
  with workerd's TypeError.
- `new WebSocket(url)` is the host's client socket answering as workerd's: `binaryType` takes
  only `"blob"` and `"arraybuffer"`, and `send()` while CONNECTING throws a TypeError, or the
  standard's InvalidStateError with `pedantic_wpt`. The `CloseEvent` global is workerd's: its
  `reason` replaces lone surrogates with U+FFFD, and Node, which has none, gets it.
- `WebSocketPair` ends start with `binaryType` `"blob"` when the project sets
  `websocket_standard_binary_type`, `"arraybuffer"` otherwise. `webSocketMessage()` of a
  hibernatable socket always receives an `ArrayBuffer`.
- A `WebSocketPair` end's `close()` checks codes and reasons as workerd does by the project's
  flags: with `pedantic_wpt` only 1000 and 3000–4999 pass, without it 1000–4999 but 1004–1006
  and 1015; a reason over 123 UTF-8 bytes is refused under `websocket_close_reason_byte_limit`
  (on from compatibility date 2026-03-03), and sent whole before it; a reason without a code is
  refused. (`new WebSocket(url)`'s `close()` is the host's, which takes only 1000 and
  3000–4999.) The `ws-close-rules*` projects check three configurations against `workerd serve`.
- workerd's `wd-websocket-hibernation` test passes on CellB; celld fails it.

## How it is checked

celld's `wsecho` and `wsclient` examples, CellB's `ws-details` project and workerd's WebSocket
tests (`wd-websocket-*`), on Node and in Chromium.

## What breaks

- **A class that extends the `WebSocket` global gets a host socket instead of an instance of
  itself.** `new WebSocket(url)` returns the host's own client socket.
- **A request that lost its `Upgrade` header on the way** is answered as a plain request
  (typically with `426 Upgrade Required`). A link that rebuilds requests must keep `Upgrade`
  ([Architecture](../architecture.md#what-breaks)).
- **A client socket to a loopback or private address opens** (`new WebSocket("ws://127.0.0.1/")`).
  `workerd serve` with a wrangler configuration connects only to public addresses
  ([Gaps](../gaps.md)).
