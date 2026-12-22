---
title: Services
description: The Cloudflare Workers services CellB runs in Node and in browsers, and the page for each.
tags: [services]
---

A Workers project names its services in `wrangler.jsonc`; CellB gives each binding the behaviour
Cloudflare documents, in Node and in a browser. Configuration CellB does not run is reported in
`project.unsupported`, never silently ignored.

| Service | Node | Browsers | Page |
|---|---|---|---|
| Workers (stateless handlers) | yes | yes | [Workers](/services/workers/) |
| Durable Objects | yes, same storage format | yes, same storage format | [Durable Objects](/services/durable-objects/) |
| Durable Object facets | yes | yes | [Facets](/services/durable-object-facets/) |
| KV | yes (workerd's engine, vendored unchanged) | yes | [KV](/services/kv/) |
| D1 | yes (workerd's engine, vendored unchanged) | yes | [D1](/services/d1/) |
| R2 | yes (workerd's engine and `r2/` layout) | yes | [R2](/services/r2/) |
| Queues | yes (workerd's engine, vendored unchanged) | yes | [Queues](/services/queues/) |
| Workflows | yes (workerd's engine) | yes | [Workflows](/services/workflows/) |
| Cron Triggers | yes | yes | [Cron Triggers](/services/cron-triggers/) |
| Static assets | yes | yes | [Static assets](/services/static-assets/) |
| Dynamic Workers (Worker Loader) | yes, a worker thread each | yes, a Dedicated Worker each | [Dynamic Workers](/services/dynamic-workers/) |
| WebSockets, hibernation | yes | yes, over MessagePorts | [WebSockets](/services/websockets/) |
| Workers AI (`ai` binding) | partial: text generation and embeddings, on an OpenAI-compatible endpoint | partial: text generation and embeddings | [Workers AI](/services/workers-ai/) |
| Browser Run (`browser` binding) | yes, on a CDP browser endpoint the host names (Kitesurf); no Live View, quick actions or recordings | yes, the same | [Browser Run](/services/browser-run/) |
| Images (`images` binding) | partial: `info()`, resize, rotate, flip, re-encode on sharp | partial: the same on `OffscreenCanvas` | [Compatibility](/compatibility/) |
| Containers | experimental: Wasmer or Lifo | experimental, in workers | [Containers](/services/containers/) |

Python Workers (Pyodide) are out of scope. How each answer compares with workerd is on the
[compatibility](/compatibility/) page.
