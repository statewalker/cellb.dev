---
"@statewalker/cellb": minor
---

A browser, or any runtime without sockets, can be a live node of a workerd cluster. It calls objects that workerd instances and CellB nodes own, and serves its own objects to them, through a relay that pipes its sessions to their TCP cluster ports.

The relay is built on webrun-wire:
- one webrun-rpc port multiplexer runs over any message pipe: a WebSocket (`@statewalker/webrun-streams-ws`), a MessagePort, or another webrun-wire adapter;
- each session is a port, carried as a webrun `Duplex`;
- only the multiplexer's envelopes are encoded, msgpack by default, while the sessions' Cap'n Proto bytes pass through as they are; on a MessagePort both ends may ask for `codec: "structured"` and clone the envelopes instead;
- the relay holds no key: the node makes and checks the CONNECT's MAC with WebCrypto.

API:
- On Node: `serveClusterRelay(pipe)` serves the relay over a pipe; `attachClusterBridge(server)` mounts it as a WebSocket at `/cluster`.
- In the browser: `relayTransport(pipe)` or `webSocketRelay(url)` open it, and the bucket takes `cluster: { key, bridge }`.
- `browserClusterNode`, `workerdDebugPort` and `relayDial` expose the transport-free parts.

Fixes found by calls bouncing between workerd and CellB objects:
- A promise that resolves to null is resolved to a capability whose calls fail. kj aborted the connection on a `none` descriptor.
- A substream releases its callback once it has ended. A fetch that workerd answers by passing on a response from CellB, back to CellB, no longer hangs.
- Errors cross to workerd in its tunneled form (`jsg.<Name>: <message>`). workerd showed them as internal errors before.
- A node's record is written by one write at a time. An `advertise` racing the first lease write no longer fails.
