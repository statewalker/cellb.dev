---
"@statewalker/cellb": minor
---

A browser can be a live node of a workerd cluster. It calls objects that workerd instances and CellB nodes own, and serves its own objects to them, through a relay that pipes WebSockets to their TCP cluster ports. `attachClusterBridge` (from `@statewalker/cellb/node`) mounts the relay; in the browser, the bucket takes `cluster: { key, bridge }`. The relay holds no key: the browser makes and checks the CONNECT's MAC with WebCrypto. `workerdDebugPort` and `browserClusterNode` expose the transport-free halves.

Fixes found by calls bouncing between workerd and CellB objects:
- A promise that resolves to null is resolved to a capability whose calls fail. kj aborted the connection on a `none` descriptor.
- A substream releases its callback once it has ended. A fetch that workerd answers by passing on a response from CellB, back to CellB, no longer hangs.
- Errors cross to workerd in its tunneled form (`jsg.<Name>: <message>`). workerd showed them as internal errors before.
- A node's record is written by one write at a time. An `advertise` racing the first lease write no longer fails.
