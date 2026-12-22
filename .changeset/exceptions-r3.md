---
"@statewalker/cellb": minor
---

The callbacks of `nodejs_compat`'s timers are the Worker's on a Node host too
(statewalker/cellb.dev#594). A callback of `setImmediate`, or of `node:timers`' `setTimeout`,
`setInterval` and `setImmediate` (imported or `require()`d), that throws is logged as the
Worker's uncaught exception, as workerd logs its timers', where it was an uncaught exception of
the host process, which ended CellB; an interval goes on. `process.nextTick` (the global's and
`node:process`') queues its callback as workerd's does, with `queueMicrotask()`: an exception is
reported at the Worker's global, the next tick runs, and a callback that is no function throws
`TypeError: cb is not a function` when its tick runs, in browsers too. The global `setImmediate`
refuses a callback that is no function with workerd's message. Read through the global object,
`setTimeout`, `setInterval`, `clearTimeout` and `clearInterval` (and with nodejs_compat
`process`, and on Node `setImmediate`) are the Worker's own, as on workerd
(`globalThis.setTimeout === setTimeout`), in bundles on every host; such a property assigned is
read back as assigned, and a module that binds the name it reads (`export const setTimeout =
globalThis.setTimeout?.bind(globalThis)`, as unenv's `node:timers`) gets the global. On Node
`setImmediate` is still Node's, run in Node's check phase (docs/gaps.md).

Code a Worker Loader loads gets the Node.js modules of its own date and flags, as on workerd
(statewalker/cellb.dev#595): `node:async_hooks` alone under `nodejs_als`, and every `node:*`
module (by its bare name too) under `nodejs_compat`. On Node a loaded Worker's thread had none of
them, whatever its flags (`No such module "node:buffer"`), and in the project's realm
`nodejs_als` alone gave none; they are the thread's own Node.js modules. In a browser, where
loaded code had none either, they are CellB's polyfills, in a loaded Worker's isolate, in the
project's realm, and on an in-browser site under the project's nodejs_compat.

`AsyncLocalStorage` is workerd's on every host (statewalker/cellb.dev#596): `enterWith()` and
`disable()` throw `asyncLocalStorage.enterWith() is not implemented` and
`asyncLocalStorage.disable() is not implemented`, and `exit()` runs its callback with no store,
as `run(undefined, …)`. On Node both worked as Node's (and Node's `exit()` disabled the store),
and in a browser `enterWith()` worked and `disable()` dropped the store; this holds under
nodejs_compat and under `nodejs_als` alone, for the project's code and for code a Worker Loader
loads. On Node, nodejs_compat's `process.getBuiltinModule("node:async_hooks")` gives the module
the Worker imports, with the same classes, as on workerd: it gave Node's own, which bound
nothing to a request.

Code a Worker Loader loads follows its own compatibility date and flags for its listeners'
exceptions and its AsyncLocalStorage binding, as on workerd (statewalker/cellb.dev#600): under
its own `spec_compliant_dispatch_exceptions` a listener's exception is reported at its own global
scope (its own `error` listeners, not its loader's), and without it the exception propagates out
of `dispatchEvent()`; each call into it is a request of its own, so under its own
`bind_asynclocalstorage_snapshot_to_request` a function bound in one call throws in the next. It
followed its loader's flags in the project's realm, and in an isolate reported every exception
and bound nothing. A loaded Worker's thread on Node has workerd's `addEventListener`,
`EventTarget`, `reportError` and the other event globals, which it lacked.

Worker code's event targets call the `on<type>` handler workerd calls (statewalker/cellb.dev#598):
the `on<type>` property of any event target, not only the standard handler attributes
(`target.onfoo = fn` before `dispatchEvent(new Event("foo"))`, and the global's
`globalThis.onfoo`, on Node its `globalThis.onerror` too), read before the listeners run and
called after the capturing ones and before the others, with the global as `this`. On Node every
listener of an event now sees its `currentTarget` and `eventPhase`, which Node's own EventTarget
cleared after the first listener.

A listener of Worker code that returns a value (an `async` listener's promise) gets workerd's
warning, once per event target, in the inspector of the Node process or thread it runs in
(statewalker/cellb.dev#601): `An event handler returned a promise that will be ignored…`, which
a DevTools attached to `node --inspect` shows. Nothing is printed, as workerd prints it only
under `--verbose`. A WebSocket's `on<type>` handler's return value counts as a listener's.

A Worker's `new WebSocket(url)` client socket whose `message` listener throws is errored out as
on workerd (statewalker/cellb.dev#599): an `error` event carries the exception, the socket is
CLOSED without a `close` event, later sends and closes do nothing, and on Node its connection is
dropped (the server sees 1006). `cellb serve` passes WebSocket closes as `workerd serve` does:
an end its listener failed drops the client's connection (it was closed with 1000), a close
without a code stays without one (1005), a client's 1001 or 1011 reaches the Worker's end as it
came (the bridge threw an uncaught `InvalidAccessError` on it), and a client that goes away is
a disconnect (1006). Sockets through celld's peer tunnel to an object on another node do the
same.

A request answered with a WebSocket is traced as workerd traces it (statewalker/cellb.dev#599):
it lasts as long as the session, records no `http.response.status_code` (neither does the
`fetch` span of a subrequest that asks for a WebSocket), and ends with outcome `exception` (the
exception workerd reports, `Error: Network connection lost.`) when a listener of the Worker's
own end failed it, `responseStreamDisconnected` when the client went away, else `ok`. A Durable
Object whose standard WebSocket a listener failed can hibernate again (it stayed pinned, waiting
for a `close` event that never comes).

Each call into a Worker's entrypoints, through `ctx.exports` or a service binding (to the Worker
itself or to another project of a fragment host), is a request of the callee's own, as on workerd
(statewalker/cellb.dev#597): with `bind_asynclocalstorage_snapshot_to_request` a function
`AsyncLocalStorage` bound in the caller throws in the callee, one bound in one call throws in the
next, and the callee binds by its own compatibility flags; its rejections are its own Worker's.

An RpcTarget a stateless request sends (to a Durable Object, say) is called back in that request,
as on workerd (statewalker/cellb.dev#597): a function `AsyncLocalStorage` bound in another request
throws in its methods, where it ran.

An `AsyncResource` made in a request inside an `AsyncLocalStorage` run of `undefined` (or in
`exit()`, or after an `await` in one) is bound to that request, as workerd's async frame binds it
(statewalker/cellb.dev#597): it throws in another request, where it ran.
