---
title: Compatibility
description: How CellB answers next to workerd and celld, feature by feature, and how each answer is checked.
tags: [compatibility]
---

# Compatibility with workerd and celld

[workerd](https://github.com/cloudflare/workerd) is Cloudflare's open-source Workers runtime and
CellB's reference: CellB's behaviour is aligned with the real `workerd serve`
([ADR](/compatibility/workerd-is-the-reference/)). CellB runs Workers projects unchanged, stores
cells in workerd's format or in [celld](https://github.com/denoland/celld)'s, and joins clusters of
either on one shared bucket.

Each scenario is recorded on the real runtimes and replayed against CellB in Node and in Chromium:
celld's examples, CellB's own probe projects and workerd's Durable Object tests. Scenarios not yet
aligned with workerd are still judged by celld 0.6.3 ([Conformance](/compatibility/conformance/)).

| Feature | celld 0.6.3 | CellB, Node | CellB, browsers | How CellB is checked |
|---|---|---|---|---|
| Workers (stateless handlers) | supported | yes | yes | `hello`, `webapi`, `router`, `body` |
| Durable Objects / cells | supported | yes, same storage format | yes, same storage format | `counter`, `rpc`, `alarm`, workerd's tests; cells cross celld ↔ CellB |
| Durable Object facets | supported | yes | yes | `facets`, `facets-api` |
| KV | supported | yes (celld's code) | yes | `kv`, `kv-details` |
| Queues | supported | yes (celld's code) | yes | `queues`, `queues-api` |
| D1 | supported | yes (Miniflare's simulator) | yes | `d1`, D1 migrations |
| R2 | supported | yes, celld's bucket layout | yes | `r2`, `r2-api`, `r2-advanced` |
| Workflows | supported | yes (celld's engine) | yes | `workflow`, `workflow-api` |
| Cron triggers | supported | yes | yes | `cron` |
| Static assets | supported | yes (Cloudflare's behaviour where celld has bugs) | yes | `static-assets`, `assets-api` |
| Dynamic Workers (Worker Loader) | supported | yes, a worker thread each | yes, a Dedicated Worker each | `dynamic-worker-tails`, the Worker Loader scenarios |
| WebSockets, hibernation | supported | yes | yes, over MessagePorts | `wsecho`, `wsclient`, `wd-websocket-*` |
| Vectorize-style search | example | yes | yes | `vectordb` |
| Workers AI (`ai` binding) | no binding | yes, on an OpenAI-compatible endpoint | yes | `p14-workers-ai`, Flue's `cloud` agent |
| Python Workers (Pyodide) | supported | no, out of scope | no | not run |
| Containers | experimental | experimental, Wasmer or Lifo | experimental, in workers | `packages/containers` tests and Chromium e2e |
| Agent frameworks: Flue, pi, opencode | examples | yes, offline against a fake model | Flue | [Flue](/examples/flue/), [pi and opencode](/examples/agents/) |

## Read more

- [Compatibility with celld](/compatibility/celld/): where CellB and celld differ.
- [Storage formats](/compatibility/workerd-format/): celld's or workerd's, and CellB nodes in a workerd cluster.
- [Conformance](/compatibility/conformance/): how the recorded answers are judged.
- [Gaps](/compatibility/gaps/): what CellB does not do yet.
