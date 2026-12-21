---
"@statewalker/cellb": patch
---

`ctx.exports` holds Workflows as workerd does (statewalker/cellb.dev#533): a `WorkflowEntrypoint` class is there only when a Workflow is declared of it, and then as a binding of that Workflow (an object of its own, with `env`'s methods, not `env`'s object), after the `WorkerEntrypoint` classes; a `WorkflowEntrypoint` class no Workflow is declared of has no entry. The classes of the services the host runs beside the Worker (KV, D1, Queues, cron and the Workflows engine's `miniflare-workflows-<name>`) are no longer in `ctx.exports`. A Workflow binding is a `WorkflowImpl` (`[object WrappedBinding]`), its instances `InstanceImpl`, as workerd names them. `createCellRuntime` takes `exportedModule` (the module `ctx.exports` is made of, when `worker` also holds the host's classes) and `workflowExports`. Nothing stored changes.
