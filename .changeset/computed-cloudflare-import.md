---
"@statewalker/cellb": patch
---

Loaded code (Worker Loader) that imports `cloudflare:workers` by a computed specifier (`await import(name)`) gets its own module, with the `env` its `WorkerCode` gave, as on workerd: on Node (in the Worker's realm and in an isolate, `cloudflare:workflows` too) and in the browser. It failed with Node's "Received protocol 'cloudflare:'" before.
