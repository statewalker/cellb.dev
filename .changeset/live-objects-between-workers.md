---
"@statewalker/cellb": minor
---

Workers of one runtime pass live objects to each other through their service bindings, as on
workerd: functions, `RpcTarget`s, stubs, class handles, Requests, Responses and several streams.
Before, such a call failed with `DataCloneError`. Over a link to another host they still do.

A Durable Object can store another Worker's `ctx.exports.X({ props })` stub, class handle or
persistent stub: read back, it reaches the Worker it came from. A facet of another Worker's class
has that Worker's `ctx.exports`, compatibility flags and stored stubs, not its parent's. Values
stored before read as they did. `loadProject` takes `serviceName`, the name other projects reach
the project by; a fragment host gives each fragment's id.
