---
"@statewalker/cellb": patch
---

A call into a `WorkerEntrypoint` (`ctx.exports.X.method()`, a loaded Worker's `getEntrypoint()`) now hands its caller the error as workerd does: the standard error type, message, stack and cause, without the error's other own properties (a `code`), as Durable Object stubs already did. A loaded Worker's modules follow workerd's Worker Loader: a `data` module is an `ArrayBuffer` default export (it was refused, as celld refuses it) and a compiled `WebAssembly.Module` may be given as a module itself; code workerd refuses is refused with its `TypeError`s: no modules, a module given as a string whose name ends in neither `.js` nor `.py` (for `.ts`, `.tsx` and `.jsx`, with workerd's hint to bundle them first; CellB still runs no Python), an object naming no kind or more than one, `data` that is no buffer. Nothing stored changes.

In a browser, two fixes for code a Worker Loader runs in its own isolate: a deleted facet of its classes starts empty again in workerd's storage format (it kept its data where no log was kept, as its files are the isolate's own), and an exception nothing awaits (a timer's, `ctx.abort()` called from one) stays in the isolate, reported there, as on Node and workerd; it reached the page or worker that loaded the project as that realm's own uncaught error.
