---
"@statewalker/cellb": minor
---

**Idle Durable Objects hibernate by default** (#435), as workerd evicts them. An object idle for 10 s (`DEFAULT_HIBERNATE_AFTER_MS`, workerd's idle timeout) loses its instance and its in-memory state. Its KV and SQL storage, its alarms and its hibernatable WebSockets stay, and the next request, alarm or socket message constructs the class again, with `blockConcurrencyWhile` in the constructor respected. RPC stubs that other objects hold keep working across eviction.

- **Turning it off or tuning it.** `hibernateAfterMs` takes a number of ms, or `false` to keep objects in memory until `close()` (the behaviour before this version). It is accepted by `createCellRuntime` and now also by `loadProject` (`LoadProjectOptions.hibernateAfterMs`, on Node and in browsers).
- **Fix: a streaming response keeps its object in memory.** Before this change, an object could be hibernated while a response body it returned was still being written, so the next request built a second instance beside the one still writing. The object now stays in memory until the body ends, is cancelled, or is dropped unread. An event in flight (an alarm handler too) and a standard (`accept()`ed) WebSocket also still keep it in memory.
- **Idle time follows the runtime's `clock`**, so a test clock drives the sweep.
- **Known gap:** timers and requests an object leaves running after its event returns do not keep it in memory (`docs/gaps.md`).
