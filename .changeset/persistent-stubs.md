---
"@statewalker/cellb": minor
---

**Persistent stubs** (#393), as workerd's `allow_irrevocable_stub_storage` provides them. `ctx.restore(params)`, in a Durable Object with a `[restore](params)` method (`import { restore } from "cloudflare:workers"`), returns a stub that can be passed over RPC and kept in Durable Object storage.

- A call on the stub reaches the target `[restore](params)` returns. `[restore]` runs once per stub, on its first call.
- A stub read back from storage restores again, after a restart too, waking the object if it is not running.
- `params` may hold other persistent stubs.

Cloudflare OS builds its gadget hooks this way. A facet's persistent stub works while it is live, but cannot be stored.
