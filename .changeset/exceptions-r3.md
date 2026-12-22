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
