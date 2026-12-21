---
"@statewalker/cellb": patch
---

Checked against workerd 1.20261217.1. In a cluster with workerd 1.20261217.1, calls from a workerd object to a CellB object no longer fail with "Network connection lost" after the first one on a peer session: the JS RPC session stays open while its call runs. Calls between nodes carry the object's name, an empty one too, and an object a peer's call opens takes it as `ctx.id.name` when it hashes to the object's id, as workerd does. OpenTelemetry export follows workerd 1.20261217.1: `url.full`, `url.scheme`, `server.address`, `server.port`, `url.path` and `url.query` are set where the URL is tagged (the root fetch span and each `fetch` span), an error span's status carries no message, and an uncaught exception's `exception.message` and `exception.stacktrace` are left out when empty (an object without a message reads `#<Object>`).
