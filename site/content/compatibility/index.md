---
title: Compatibility with workerd
description: How CellB answers next to workerd, feature by feature, and how each answer is checked.
tags: [compatibility]
---

[workerd](https://github.com/cloudflare/workerd) is Cloudflare's open-source Workers runtime and
CellB's reference ([why](/compatibility/workerd-is-the-reference/)): CellB stores objects in its
format, joins its clusters, and replays the answers of the real `workerd serve`. It also runs
Workers projects unchanged.

- **196 / 206**: same answers as `workerd serve`;
- **234**: recorded scenarios;
- **2**: hosts replayed, Node and Chromium;
- **10**: known gaps (scenarios CellB does not pass yet).

`workerd serve` records answers for 206 scenarios, and CellB matches 196 of them. Two of the other
ten need what plain JavaScript cannot give: workerd's patched SQLite (`wd-sql-default`) and
holding the reactions of a `new Promise()` settled by another request
(`do-cross-request-promises-executor`). The third is `TRACE`, which workerd's `Request` takes and
the host's, which CellB's is built on, refuses (`request-flags-trace`). The fourth is a
header name above U+007F, or an empty one, which workerd's `Headers` take and the host's refuse
(`headers-text-names`). Two more are what Worker code does at global scope: CellB gives
random values there (`modules-global-scope-random`), where workerd refuses them, and its `env`
holds no bindings there yet (`modules-global-scope-bindings`). The last three are host classes
CellB keeps: Node has no `Temporal` (`global-temporal`), and a body's Blob is the host's, which
parses its type whatever the flags (`blob-mime-type-legacy`) and converts a lone surrogate in a
string part (`blob-string-parts`). On Node, the global `setImmediate` is Node's, which runs in
its event loop's check phase, before 0 ms timers set earlier (`node-timers-order`).
28 more cannot be recorded by `workerd serve`: 27 need a field its `wrangler.jsonc` cannot express
(`services`, `worker_loaders`), and the same workerd records them
through Miniflare, and CellB matches 27 of them. Only `vectordb`, whose SQL needs sqlite-vec,
which workerd lacks, is still judged by celld.
The [matrix](/compatibility/workerd-matrix/) lists every scenario. 10 scenarios are
known differences, listed on [Known gaps](/compatibility/gaps/). All 234 recorded scenarios are
replayed in Node on every pull request and in Chromium. How the recorded answers are judged is in
[Conformance](/compatibility/conformance/).

[celld](https://github.com/denoland/celld) is deprecated: CellB's target is full compatibility with
workerd, not with celld. New data is stored in workerd's format. Data an older CellB stored in celld
0.6.3's format still opens in that format, with a deprecation warning
([Compatibility with celld](/compatibility/celld/)).

Every name in the last column opens an example page or the test that checks it. An example page
shows the project's code, and a button that runs it on CellB in this tab and shows its answers next
to the recorded ones.

| Feature | workerd serve | CellB (Node / Chromium) | CellB vs workerd | How CellB is checked |
|---|---|---|---|---|
| Workers (stateless handlers) | yes | yes | 88 of 96 alike; 8 of 8 alike through Miniflare | [hello](/compatibility/conformance/hello/), [fetcher-redirects](/compatibility/conformance/fetcher-redirects/), [fetcher-crossing](/compatibility/conformance/fetcher-crossing/), [webapi](/compatibility/conformance/webapi/), [router](/compatibility/conformance/router/), [body](/compatibility/conformance/body/) |
| Compatibility flags | yes: a project's date and flags, compiled by workerd | yes: compiled as workerd compiles them; 33 of workerd's 218 flags honoured both ways, each other one marked in the [matrix](/compatibility/workerd-matrix/#compatibility-flags) | 19 of 19 alike | [compat-dated](/compatibility/conformance/compat-dated/), [compat-early](/compatibility/conformance/compat-early/), [compat-early-on](/compatibility/conformance/compat-early-on/) |
| Node.js compatibility | yes: `nodejs_compat` | yes: `node:*` modules, `Buffer` and `process`, AsyncLocalStorage | 9 of 9 alike | [node-compat](/compatibility/conformance/node-compat/), [wd-als](/compatibility/conformance/wd-als/), [als-snapshot](/compatibility/conformance/als-snapshot/) |
| HTMLRewriter | yes | yes (lol-html, the parser workerd uses, compiled to WebAssembly) | 2 of 2 alike | [html-rewriter](/compatibility/conformance/html-rewriter/), [html-rewriter-async](/compatibility/conformance/html-rewriter-async/) |
| RPC (stubs, pipelining, streams) | yes | yes | 5 of 5 alike; 6 of 6 alike through Miniflare | [rpc](/compatibility/conformance/rpc/), [worker-details-pipeline](/compatibility/conformance/worker-details-pipeline/), [worker-details-rpc-target](/compatibility/conformance/worker-details-rpc-target/), [wd-stub-storage](/compatibility/conformance/wd-stub-storage/) |
| Durable Objects / cells | yes, its own storage format | yes, same storage format and the same data directory as `workerd serve --data-dir` | 15 of 16 alike; 1 of 1 alike through Miniflare | [counter](/compatibility/conformance/counter/), [storage-details](/compatibility/conformance/storage-details/), [do-ids](/compatibility/conformance/do-ids/), [async](/compatibility/conformance/async/), [workerd's tests](/compatibility/conformance/examples/), [cells moved between workerd and CellB](https://github.com/statewalker/cellb.dev/tree/HEAD/packages/cellb/e2e) |
| Durable Object alarms | yes | yes | 7 of 7 alike | [alarm](/compatibility/conformance/alarm/), [alarm-retry](/compatibility/conformance/alarm-retry/), [wd-actor-alarms](/compatibility/conformance/wd-actor-alarms/) |
| Durable Object SQL storage | yes: `ctx.storage.sql` | yes | 4 of 5 alike | [wd-sql](/compatibility/conformance/wd-sql/), [wd-sql-cursor-close](/compatibility/conformance/wd-sql-cursor-close/), [wd-sql-default](/compatibility/conformance/wd-sql-default/) |
| Durable Object facets | not in workerd serve: no `worker_loaders` | yes | 2 of 2 alike; 2 of 2 alike through Miniflare | [facets](/compatibility/conformance/facets/), [facets-api](/compatibility/conformance/facets-api/) |
| KV | yes, its own KV | yes (workerd's KV engine, vendored unchanged) | 5 of 5 alike | [kv](/compatibility/conformance/kv/), [kv-details](/compatibility/conformance/kv-details/) |
| Queues | yes, its own queues | yes (workerd's queues engine, vendored unchanged) | 3 of 3 alike | [queues](/compatibility/conformance/queues/), [queues-api](/compatibility/conformance/queues-api/), [queues-details](/compatibility/conformance/queues-details/) |
| D1 | yes, its own D1 | yes (workerd's D1 engine, vendored unchanged) | 3 of 3 alike | [d1](/compatibility/conformance/d1/), [d1-details](/compatibility/conformance/d1-details/), [D1 migrations](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p08d-d1-migrations.test.ts) |
| R2 | yes, its own R2 | yes (workerd's R2 engine, vendored unchanged, workerd's `r2/` layout) | 4 of 4 alike | [r2](/compatibility/conformance/r2/), [r2-api](/compatibility/conformance/r2-api/), [r2-advanced](/compatibility/conformance/r2-advanced/), [r2-details](/compatibility/conformance/r2-details/) |
| Workflows | yes, its own engine (`--experimental`) | yes (workerd's engine, vendored unchanged) | 5 of 5 alike | [workflow](/compatibility/conformance/workflow/), [workflow-api](/compatibility/conformance/workflow-api/), [workflow-engine](/compatibility/conformance/workflow-engine/), [workflow-restart](/compatibility/conformance/workflow-restart/) |
| Cron triggers | yes | yes | 1 of 1 alike | [cron](/compatibility/conformance/cron/) |
| Static assets | yes, its own | yes (workerd's assets router, ported; workerd's ETags) | 5 of 5 alike | [static-assets](/compatibility/conformance/static-assets/), [assets-api](/compatibility/conformance/assets-api/), [assets-force](/compatibility/conformance/assets-force/), [assets-drop](/compatibility/conformance/assets-drop/) |
| Dynamic Workers (Worker Loader) | not in workerd serve: no `worker_loaders` | yes: a worker thread each on Node, a Dedicated Worker each in Chromium with `isolateScript` (the browser `loadProject` sets it) | 10 of 10 alike through Miniflare | [dynamic-worker-tails](/compatibility/conformance/dynamic-worker-tails/), [wd-worker-loader](/compatibility/conformance/wd-worker-loader/), [isolation-api](/compatibility/conformance/isolation-api/) |
| WebSockets, hibernation | yes | yes (over MessagePorts in Chromium) | 19 of 19 alike | [wsecho](/compatibility/conformance/wsecho/), [wsclient](/compatibility/conformance/wsclient/), [ws-details](/compatibility/conformance/ws-details/), [wd-websocket-constructor](/compatibility/conformance/wd-websocket-constructor/), [wd-websocket-hibernation](/compatibility/conformance/wd-websocket-hibernation/) |
| Vectorize-style search | not: no `sqlite_vec` flag | yes | 1 judged by celld 0.6.3, as workerd cannot run it | [vectordb](/compatibility/conformance/vectordb/) |
| Workers AI (`ai` binding) | no binding | partial: text generation and embeddings, on an OpenAI-compatible endpoint | not recorded | [p14-workers-ai](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p14-workers-ai.test.ts), [Flue's cloud agent](/examples/flue/) |
| Browser Run (`browser` binding) | no binding | yes, on a CDP browser endpoint the host names (Kitesurf): `@cloudflare/puppeteer` sessions, screenshots and PDFs; no Live View, quick actions or recordings | not recorded | [p95-browser-run](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p95-browser-run.test.ts), [p95-browser-run-kitesurf](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p95-browser-run-kitesurf.test.ts), [Browser Run](/services/browser-run/) |
| Images (`images` binding) | not in workerd serve; `wrangler dev` has it (Miniflare, on sharp) | partial: `info()`, resize, rotate, flip and re-encode, on sharp in Node and on `OffscreenCanvas` in Chromium (no AVIF or GIF output there) | not recorded | [p93-images-binding](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p93-images-binding.test.ts), [EmDash's `/_image`](/examples/emdash/) |
| Agent frameworks: Flue, pi, opencode | not run on it | yes, offline against a fake model (only Flue in Chromium) | not recorded | [Flue agent app](/examples/flue/), [pi and opencode](/examples/agents/) |
| Python Workers (Pyodide) | experimental, from config.capnp only (`python_workers` flag); `workerd serve` refuses a `.py` main in a wrangler config | no: refused with a clear message ([#400](https://github.com/statewalker/cellb.dev/issues/400)); run Python in a container instead | not recorded | [p94](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p94-python-workers.test.ts) |
| Containers | not supported in `wrangler.json` | experimental: WASIX software in Wasmer sandboxes, or Lifo (in workers in Chromium) | not recorded | [Containers](/services/containers/), [Python in Wasmer (live)](https://containers.cellb.dev/python/), [a notebook in Lifo (live)](https://containers.cellb.dev/notebook/), [Containers per node](/platform/containers/capacity/) |
| Telemetry (OTLP traces and logs) | yes: `OTEL_EXPORTER_OTLP_*`, or `WORKERD_OTEL=1` into the bucket | the same requests and rows in Node; no export in Chromium | byte for byte, ids, times and stacks aside | [p93](https://github.com/statewalker/cellb.dev/blob/HEAD/packages/cellb/test/p93-telemetry-otlp.test.ts), [Telemetry](/compatibility/telemetry/) |

`workerd serve` is workerd 1.20261217.1, run from each project's `wrangler.jsonc`. "CellB vs
workerd" counts the row's scenarios `workerd serve` records and those where CellB gives the same
answers, then the ones it cannot record, which the same workerd records through Miniflare.
The browser is Chromium; `pnpm e2e:firefox` runs the browser suite in Firefox, where it passes too,
with [known differences](/compatibility/gaps/); WebKit is not run. What data an older CellB stored
in celld's format still gets is in [Compatibility with celld](/compatibility/celld/).

workerd itself does not support Workers AI, AI Search, Vectorize, Hyperdrive, Browser Rendering,
Images, Stream, Email Workers, Containers in `wrangler.json`, Pipelines, Workers for Platforms or
VPC Services ([its README](https://github.com/cloudflare/workerd#supported-services)). Where CellB
offers one of these (Workers AI, Browser Run, containers, a vector search example), it is CellB's own, with no
workerd answer to compare.

## Read more

- [Compatibility with celld](/compatibility/celld/): celld is deprecated; what its format still gets.
- [Storage formats](/compatibility/workerd-format/): workerd's, the default for new data, or celld's, and CellB nodes in a workerd cluster.
- [Conformance](/compatibility/conformance/): how the recorded answers are judged.
- [Known gaps](/compatibility/gaps/): what CellB does not do yet.
