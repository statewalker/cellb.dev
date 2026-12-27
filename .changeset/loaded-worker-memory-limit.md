---
"@statewalker/cellb": minor
---

On Node, a Worker Loader can limit the memory of each Worker it loads, as workerd's `workerLoader.limits.memoryMb`: `"worker_loaders": [{ "binding": "LOADER", "limits": { "memory_mb": 128 } }]`, or `WORKERD_ISOLATE_MEMORY_MB` for the loaders that set none. A Worker over its limit ends alone: its calls reject with `Worker has exceeded memory limit.`, the next `get()` of its id loads it again, and handles taken before keep failing. Without a limit nothing changes: a Worker that fills its memory can end the process, as in workerd. `dispose()` now also stops loops that Node.js 24 could not stop.
