---
title: Compatibility with workerd
description: How CellB answers next to workerd, feature by feature, and how each answer is checked.
tags: [compatibility]
---

[workerd](https://github.com/cloudflare/workerd) is Cloudflare's open-source Workers runtime and
CellB's reference: CellB's behaviour is aligned with the real `workerd serve`
([ADR](/compatibility/workerd-is-the-reference/)). CellB stores objects in its format, joins its
clusters, and replays the answers of the real `workerd serve`. It also runs Workers projects
unchanged. workerd has absorbed what celld did (`workerd serve ./wrangler.json`, clusters on one
bucket), and celld.dev now leads to workerd; CellB still stores cells in
[celld](https://github.com/denoland/celld) 0.6.3's format and joins existing celld fleets.

- **37 / 71**: same answers as `workerd serve`;
- **88**: recorded scenarios;
- **2**: hosts replayed, Node and Chromium;
- **15**: known differences.

Of the 71 scenarios `workerd serve` runs, CellB gives the same answers in 37; each other one is
pinned with its reason, in most of them because CellB still answers as celld did where the two
differ. celld 0.6.3 had its last release in October 2026. It is still the recorded
judge of most of the 88 scenarios (5 are judged by workerd) until the judge moves to workerd
([#331](https://github.com/statewalker/cellb.dev/issues/331)). CellB replays them in Node on every
pull request and in Chromium in the browser test suite; 15 are
[known differences](/compatibility/gaps/). How the recorded answers are judged is in
[Conformance](/compatibility/conformance/).

Every name in the last column opens an example page or the test that checks it. An example page
shows the project's code, and a button that runs it on CellB in this tab and shows its answers next
to the recorded ones.

| Feature | workerd serve | CellB, Node | CellB, Chromium | CellB vs workerd | celld 0.6.3 | How CellB is checked |
|---|---|---|---|---|---|---|
| Workers (stateless handlers) | yes | yes | yes | 4 of 4 alike | supported | [hello](/examples/hello/), [webapi](/examples/webapi/), [router](/examples/router/), [body](/examples/body/) |
| Durable Objects / cells | yes, its own storage format | yes, same storage format | yes, same storage format | 4 of 4 alike | supported | [counter](/examples/counter/), [rpc](/examples/rpc/), [alarm](/examples/alarm/), [async](/examples/async/), [workerd's tests](/examples/conformance/), [cells moved between celld and CellB](https://github.com/statewalker/cellb.dev/tree/HEAD/packages/cellb/e2e) |
| Durable Object facets | not in workerd serve: no `worker_loaders` | yes | yes | not recorded | supported | [facets](/examples/facets/), [facets-api](/examples/facets-api/) |
| KV | yes, its own KV | yes (celld's code) | yes | 1 of 2 alike, others as celld | supported | [kv](/examples/kv/), [kv-details](/examples/kv-details/) |
| Queues | yes, its own queues | yes (celld's code) | yes | 1 of 3 alike, others as celld | supported | [queues](/examples/queues/), [queues-api](/examples/queues-api/), [queues-details](/examples/queues-details/) |
| D1 | yes, its own D1 | yes (Miniflare's simulator) | yes | 0 of 2 alike, others as celld | supported | [d1](/examples/d1/), [d1-details](/examples/d1-details/), [D1 migrations](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p08d-d1-migrations.test.ts) |
| R2 | yes, its own R2 | yes, celld's bucket layout | yes | 2 of 4 alike, others as celld | supported | [r2](/examples/r2/), [r2-api](/examples/r2-api/), [r2-advanced](/examples/r2-advanced/), [r2-details](/examples/r2-details/) |
| Workflows | yes, its own engine | yes (celld's engine) | yes | 0 of 2 alike, others as celld | supported | [workflow](/examples/workflow/), [workflow-api](/examples/workflow-api/) |
| Cron triggers | yes | yes | yes | 1 of 1 alike | supported | [cron](/examples/cron/) |
| Static assets | yes, its own | yes (Cloudflare's behaviour where celld has bugs) | yes | 0 of 4 alike, others as celld | supported | [static-assets](/examples/static-assets/), [assets-api](/examples/assets-api/), [assets-force](/examples/assets-force/), [assets-drop](/examples/assets-drop/) |
| Dynamic Workers (Worker Loader) | not in workerd serve: no `worker_loaders` | yes, a worker thread each | yes, a Dedicated Worker each with `isolateScript` (the browser `loadProject` sets it) | not recorded | supported | [dynamic-worker-tails](/examples/dynamic-worker-tails/), [wd-worker-loader](/examples/wd-worker-loader/), [isolation-api](/examples/isolation-api/) |
| WebSockets, hibernation | yes | yes | yes, over MessagePorts | 3 of 5 alike, others as celld | supported | [wsecho](/examples/wsecho/), [wsclient](/examples/wsclient/), [ws-details](/examples/ws-details/), [wd-websocket-constructor](/examples/wd-websocket-constructor/), [wd-websocket-hibernation](/examples/wd-websocket-hibernation/) |
| Vectorize-style search | not: no `sqlite_vec` flag | yes | yes | not recorded | example | [vectordb](/examples/vectordb/) |
| Workers AI (`ai` binding) | no binding | partial: text generation and embeddings, on an OpenAI-compatible endpoint | partial: text generation and embeddings | not recorded | no binding | [p14-workers-ai](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p14-workers-ai.test.ts), [Flue's cloud agent](/examples/flue/) |
| Images (`images` binding) | not in workerd serve; `wrangler dev` has it (Miniflare, on sharp) | partial: `info()`, and resize, rotate, flip and re-encode on sharp | partial: the same on `OffscreenCanvas` (no AVIF or GIF output) | not recorded | not checked | [p93-images-binding](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p93-images-binding.test.ts), [EmDash's `/_image`](/examples/emdash/) |
| Agent frameworks: Flue, pi, opencode | not run on it | yes, offline against a fake model | Flue | not recorded | examples (pi, opencode need the network) | [Flue agent app](/examples/flue/), [pi and opencode](/examples/agents/) |
| Python Workers (Pyodide) | experimental, from config.capnp only (`python_workers` flag); `workerd serve` refuses a `.py` main in a wrangler config | no: refused with a clear message ([#400](https://github.com/statewalker/cellb.dev/issues/400)); run Python in a container instead | no | not recorded | supported | [p94](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p94-python-workers.test.ts) |
| Containers | not supported in `wrangler.json` | experimental: WASIX software in Wasmer sandboxes, or Lifo | experimental: the same, in workers | not recorded | experimental (Docker or Podman) | [Containers](/services/containers/), [Python in Wasmer (live)](https://containers.cellb.dev/python/), [a notebook in Lifo (live)](https://containers.cellb.dev/notebook/), [Containers per node](/platform/containers/capacity/) |
| Telemetry (OTLP traces and logs) | yes: `OTEL_EXPORTER_OTLP_*`, or `WORKERD_OTEL=1` into the bucket | yes, the same requests and rows | no export | byte for byte, ids and times aside | no | [p93](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p93-telemetry-otlp.test.ts), [Telemetry](/compatibility/telemetry/) |

`workerd serve` is workerd 1.20261207.1, run from each project's `wrangler.jsonc`. "CellB vs
workerd" counts the row's scenarios recorded on it, and those where CellB gives the same answers
("as celld": where celld and workerd differ, CellB still answers as celld). The browser column is
Chromium. `pnpm e2e:firefox` runs the browser suite in Firefox, where it passes too, with
[known differences](/compatibility/gaps/); WebKit is not run. Where CellB follows celld, or
Cloudflare, is in [Compatibility with celld](/compatibility/celld/).

workerd itself does not support Workers AI, AI Search, Vectorize, Hyperdrive, Browser Rendering,
Images, Stream, Email Workers, Containers in `wrangler.json`, Pipelines, Workers for Platforms or
VPC Services ([its README](https://github.com/cloudflare/workerd#supported-services)). Where CellB
offers one of these (Workers AI, containers, a vector search example), it is CellB's own, with no
workerd answer to compare.

## Read more

- [Compatibility with celld](/compatibility/celld/): where CellB and celld differ.
- [Storage formats](/compatibility/workerd-format/): celld's or workerd's, and CellB nodes in a workerd cluster.
- [Conformance](/compatibility/conformance/): how the recorded answers are judged.
- [Gaps](/compatibility/gaps/): what CellB does not do yet.
