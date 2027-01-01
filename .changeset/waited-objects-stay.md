---
"@statewalker/cellb": patch
---

An object with `ctx.waitUntil()` work in flight stays in memory, as on workerd. Before, it was hibernated 10 seconds after its last event: a Workflow's step longer than that was started again beside itself each time its status was asked, and after its last retry the instance failed with "Attempt 6 of step … did not finish".
