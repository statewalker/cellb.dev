---
"@statewalker/cellb": patch
---

A call into a `WorkerEntrypoint` (`ctx.exports.X.method()`, a loaded Worker's `getEntrypoint()`) now hands its caller the error as workerd does: the standard error type, message, stack and cause, without the error's other own properties (a `code`), as Durable Object stubs already did. A loaded Worker's modules follow workerd's Worker Loader: a `data` module is an `ArrayBuffer` default export (it was refused, as celld refuses it) and a compiled `WebAssembly.Module` may be given as a module itself; code workerd refuses is refused with its `TypeError`s: no modules, a module given as a string whose name ends in neither `.js` nor `.py` (for `.ts`, `.tsx` and `.jsx`, with workerd's hint to bundle them first; CellB still runs no Python), an object naming no kind or more than one, `data` that is no buffer. Nothing stored changes.
