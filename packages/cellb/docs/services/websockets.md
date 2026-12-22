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
  - an end replies to the peer's close by itself, and is CLOSED in its `close` event, under
    `web_socket_auto_reply_to_close` (on from compatibility date 2026-04-07); without it the end
    is half-open: CLOSING in its `close` event, still able to send, and its own `close()` is the
    reply. `accept({ allowHalfOpen })` picks either mode whatever the date. A hibernatable socket
    (`ctx.acceptWebSocket()`) never replies by itself, whatever the date: `webSocketClose()`
    sees it CLOSING, and its `close()` is the reply. The `ws-auto-reply*` projects check four
    configurations against `workerd serve`.
  - a `message` listener that throws fails its end, as workerd's read loop does: an `error`
    event carries the exception (`Uncaught Error: …`), the end is CLOSED without a `close`
    event, the peer's end closes with 1006 (`WebSocket disconnected without sending Close
    frame.`, not clean), and later `send()`s on either end are dropped but counted in
    `bufferedAmount`. Under `spec_compliant_dispatch_exceptions` (on from 2026-09-15) the other
    listeners still get the message and a `close` listener's exception is only reported;
    without it the first exception ends the dispatch, and one from a `close` listener is
    followed by an `error` event.
- A runtime that closes drops the WebSockets its Worker's code accepted, or made and handed
  over unaccepted, whatever state their close handshake is in (half-open after the client's
  close, say), as workerd closes its connections when it shuts down: their clients see close 1006
  (`WebSocket disconnected without sending Close frame.`, not clean), and nothing keeps the
  process alive.
- A stub's `fetch()` answered with a WebSocket to a request without `Upgrade: websocket` rejects
  with workerd's TypeError.
- `new WebSocket(url)` is the host's client socket answering as workerd's: `binaryType` takes
  only `"blob"` and `"arraybuffer"`, and `send()` while CONNECTING throws a TypeError, or the
  standard's InvalidStateError with `pedantic_wpt`. A `message` listener that throws fails it as
  a WebSocketPair end fails: an `error` event, CLOSED without a `close` event, later `send()`s
  and `close()`s doing nothing, and its connection dropped, which its server sees as 1006 (in a
  browser, which cannot drop it, closed with a close frame: 1005; [Gaps](../gaps.md)). The
  `CloseEvent` global is workerd's: its `reason` replaces lone surrogates with U+FFFD, and Node,
  which has none, gets it.
- `cellb serve` passes a Worker's WebSocket's closes as `workerd serve` does, both ways: the
  code and reason as they were sent (1001 and 1011 too), a close frame without a code as one
  without (1005), and a dropped connection as one (1006: an end its listener failed drops the
  client's connection; a client that goes away is a disconnect to the Worker's end). So does a
  socket to a Durable Object on another celld node.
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
- **A client socket takes a message of any size.** workerd refuses a message of more than 32 MiB
  (128 MiB with `increase_websocket_message_size`) that a socket receives from the network: the
  sender gets close 1009 `Message is too large: <n> > 33554432`, the Worker's end an `error`
  event (`WebSocket protocol error; protocolError.statusCode = 1009; …`) and no `close` event.
  `cellb serve` refuses so for the sockets its `101` answers give; a `new WebSocket(url)` client
  socket takes any size. A WebSocketPair's ends, and the sockets between a Worker and its Durable
  Objects, have no limit on workerd either ([Gaps](../gaps.md)).
- **A client socket to a loopback or private address opens** (`new WebSocket("ws://127.0.0.1/")`).
  `workerd serve` with a wrangler configuration connects only to public addresses
  ([Gaps](../gaps.md)).
