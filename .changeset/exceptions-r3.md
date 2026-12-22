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
