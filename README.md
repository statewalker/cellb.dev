# cellb.dev

The monorepo of **cellb** (`@statewalker/cellb`): an isomorphic Durable Objects runtime with a
workerd/Cloudflare-compatible surface. The same cells run in a browser (OPFS, ServiceWorker ingress),
in Node, and alongside `workerd serve` on one shared bucket.

Live demos, each app running in your browser tab: [EmDash served from a
tab](https://emdash.cellb.dev) and [Astro (EmDash included) built in the
tab](https://astro.cellb.dev).

## What cellb does, next to workerd

[workerd](https://github.com/cloudflare/workerd) is Cloudflare's open-source Workers runtime, and
cellb's reference: cellb's behaviour is aligned with the real `workerd serve`
([ADR](packages/cellb/docs/adr/2026-12-04-workerd-is-the-reference.md)). cellb runs Workers
projects unchanged, in Node and in browsers, stores cells in workerd's format, and joins
`workerd serve --cluster-addr` clusters on one shared bucket, so one cell can be served by workerd,
then by cellb, then by workerd again. It exports traces and logs as workerd does (OTLP, or
`WORKERD_OTEL=1` rows: [Telemetry](packages/cellb/docs/telemetry.md)).

workerd has absorbed what [celld](https://github.com/denoland/celld) did: `workerd serve
./wrangler.json` runs a wrangler project, and its clusters share Durable Objects through one bucket.
celld.dev now leads to workerd, and celld is deprecated: cellb's target is full compatibility with
workerd, not with celld. New data is stored in workerd's format. Data an older cellb stored in celld
0.6.3's format still opens in that format, with a deprecation warning, but KV and Queues no longer
share their data with celld nodes ([celld](packages/cellb/docs/celld-compatibility.md)).

Each scenario is recorded on the real runtimes and replayed against cellb in Node and in Chromium:
celld's examples, cellb's own probe projects and workerd's Durable Object tests. workerd judges
every scenario it can run: 92 are recorded by `workerd serve`, of which cellb answers 90 the same
way (the two that differ are listed in
[`packages/cellb/conformance/workerd-serve-differs.ts`](packages/cellb/conformance/workerd-serve-differs.ts)),
and 17 that `workerd serve`'s `wrangler.jsonc` cannot express (`services`, `worker_loaders`) are
recorded by the same workerd through Miniflare. Only `vectordb`, whose SQL needs sqlite-vec, which
workerd lacks, is still judged by celld 0.6.3 ([Conformance](packages/cellb/docs/conformance.md),
[compatibility matrix](packages/cellb/docs/workerd-matrix.md)). Each scenario has a page on
[cellb.dev](https://cellb.dev/compatibility/conformance/examples/) that runs it in your browser and shows cellb's
answers next to the recorded ones; [cellb.dev](https://cellb.dev/#supported-services-measured-against-workerd) shows, per feature, how
many answer as workerd does.

| Feature | workerd serve | cellb, Node | cellb, browsers | How cellb is checked |
|---|---|---|---|---|
| Workers (stateless handlers) | supported | yes | yes | `hello`, `webapi`, `router`, `body` |
| Durable Objects / cells | supported | yes, same storage format | yes, same storage format | `counter`, `rpc`, `alarm`, workerd's tests; cells cross workerd ↔ cellb on one bucket (`p11o`–`p11q`) |
| Durable Object facets | supported | yes | yes | `facets`, `facets-api` |
| KV | experimental | yes (workerd's engine, vendored unchanged) | yes | `kv`, `kv-details` |
| Queues | experimental | yes (workerd's engine, vendored unchanged) | yes | `queues`, `queues-api` |
| D1 | experimental | yes (workerd's engine, vendored unchanged) | yes | `d1`, D1 migrations |
| R2 | experimental | yes (workerd's engine and `r2/` layout) | yes | `r2`, `r2-api`, `r2-advanced` |
| Workflows | experimental | yes (workerd's engine, vendored unchanged) | yes | `workflow`, `workflow-api`, `workflow-engine`, `workflow-restart`, judged by `workerd serve` |
| Cron triggers | experimental | yes | yes | `cron` |
| Static assets | experimental | yes (workerd's assets router, ported) | yes | `static-assets`, `assets-api` |
| Dynamic Workers (Worker Loader) | experimental, config.capnp only | yes, a worker thread each | yes, a Dedicated Worker each | `dynamic-worker-tails`, the Worker Loader scenarios |
| WebSockets, hibernation | supported | yes | yes, over MessagePorts | `wsecho`, `wsclient`, `wd-websocket-*` (celld fails `wd-websocket-hibernation`, cellb passes it) |
| Vectorize-style search | not supported | yes | yes | `vectordb` |
| Workers AI (`ai` binding) | not supported | yes, on an OpenAI-compatible endpoint the host names | yes | `p14-workers-ai`, Flue's `cloud` agent |
| Browser Run (`browser` binding) | not in workerd serve | yes, on a CDP browser endpoint the host names (Kitesurf), [Browser Run](packages/cellb/docs/services/browser-run.md) | yes | `p95-browser-run`, `p95-browser-run-kitesurf` |
| Python Workers (Pyodide) | experimental, config.capnp only | no: refused with a clear message ([#400](https://github.com/statewalker/cellb.dev/issues/400)); Python runs in a container | no | `p94-python-workers` |
| Containers | not in `wrangler.json` | experimental: `ctx.container` on Wasmer or Lifo (`@statewalker/cellb-containers`), reported in `unsupported` without either ([Containers](packages/cellb/docs/services/containers.md)) | experimental, in workers | `packages/containers` tests and Chromium e2e, [`packages/containers/examples/python`](packages/containers/examples/python) |
| Telemetry (OTLP traces and logs) | supported (`WORKERD_OTEL=1`: experimental) | yes, workerd's requests and rows | no export | `p93-telemetry-otlp` (a recording of workerd 1.20261217.1) |
| Agent frameworks: Flue, pi, opencode | not run on it | yes, offline against a fake model | Flue | [`examples/flue`](examples/flue), [`examples/agents`](examples/agents) |
| Agent server: CamelRun | yes, checked by hand | yes, offline; `bash` needs its own daemon | yes after 0.30.0, without `bash` | [`examples/camelrun`](examples/camelrun) |

The workerd column is its README's status (1.20261217.1); "experimental" needs `workerd serve
--experimental`. Every scenario, by feature, is in the
[compatibility matrix](packages/cellb/docs/workerd-matrix.md); what an older cellb's celld-format
data still gets is in
[`packages/cellb/docs/celld-compatibility.md`](packages/cellb/docs/celld-compatibility.md).

## Layout

```
packages/cellb/        the runtime, its browser host, conformance corpus and docs (see its README)
packages/platform/     the webrun apps as Durable Object apps (ESM CDN, user code as ESM, bundler with
                       Astro builds, notebooks), composed into one Worker for Wrangler, celld and cellb
                       (Node and browsers), with its per-host builds and end-to-end checks (see its README)
packages/platform-core/, esm-cdn/, bundler/, astro-builder/, notebooks/
                       the platform's packages (private)
packages/containers/   containers for cellb (experimental): ctx.container backed by Wasmer (WASIX)
                       sandboxes in browsers and Node, FilesApi mounts, examples (see its README)
examples/flue/         a Flue agent app (Cloudflare target, Agents SDK) on cellb, in Node and Chromium
examples/agents/       pi and opencode in Durable Objects on cellb, against the fake model
examples/cloudflare-os/  Cloudflare OS offline on workerd and on cellb (gadget exports to PDF): a scripted model, Cloudflare
                       Access and AI Gateway stand-ins, and the cellb gaps it meets
examples/camelrun/     CamelRun, a self-hosted agent API (agents, tools, schedules, Anthropic's SDK), offline on cellb in
                       Node and Chromium
examples/lunora/       Lunora's todo-app (built for Lunora's celld target) on cellb in Node and Chromium, and
                       Lunora's celld conformance run on cellb
examples/tesseract-ocr/  Tesseract OCR and PDF → PortableText in Durable Objects (wasm modules, alarms as a
                       job queue, Worker Loader) on cellb, in Node and Chromium
examples/emdash/       EmDash (Astro CMS, Cloudflare build) on cellb, in Node and served statically to a browser
                       (live: https://emdash.cellb.dev)
examples/astro-in-browser/  Astro apps, EmDash included, built from their sources in a browser tab and run there on cellb
                       (live: https://astro.cellb.dev)
examples/platform-astro/  a small Astro SSR app the platform bundles, or builds from its sources
examples/platform-demos/  the platform's demos: Astro, EmDash and Observable notebooks bundled, built or compiled
                       by the platform (packages/platform, as in this checkout), run on Wrangler, celld, cellb
examples/fake-openai/  a scripted OpenAI-compatible model endpoint the examples test against
examples/landing/      the page of https://examples.cellb.dev, which links to the published examples
apps/sandbox/          CellB sandbox: an app from a local folder, compiled and run in the tab
                       (live: https://sandbox.cellb.dev)
apps/sandbox-hub/      the sandbox's HTTPeers hub, a local Node app
apps/matrix/           a Matrix homeserver (matrix-workers, for Cloudflare Workers) on cellb in Node and
                       in a tab, used by a browser Matrix client (matrix-js-sdk) in both
site/                  the cellb.dev documentation site, built by @statewalker/site-astro (see its README)
.github/workflows/     ci (cellb's lint, typecheck, unit tests and packed package; on main, the npm release)
                       and interop against the real
                       celld and RustFS, on every pull request; examples (run by hand, on released cellb or
                       on cellb as this checkout would publish it); examples-publish (run by hand: the
                       browser examples' static builds, tested, then published); site (cellb.dev) and
                       sandbox (sandbox.cellb.dev), built on pull requests and published from main
.github/dependabot.yml weekly dependency updates, for both workspaces
.changeset/            changesets for the published package (@statewalker/cellb)
```

Two pnpm workspaces. The root one (`pnpm-workspace.yaml`) holds cellb, the platform packages, the
sandbox and the documentation site. The
examples are private apps in a workspace of their own (`examples/pnpm-workspace.yaml`, its own
lockfile) and use cellb as its users do: `@statewalker/cellb` from npm, at a released range
(a `~` range on the current release); `@statewalker/fake-openai`, which only they use, is a member of theirs. A change to
cellb reaches the examples through a release: Dependabot raises the range, and its pull request
runs them. Cellb's own storage labs (`ltx-lab`, `sqlite-lab`) are in
`packages/cellb/e2e-browser`. The one exception is `examples/platform-demos`: it checks the platform as it is in this
checkout (`packages/platform`'s build and scripts), so it needs the root workspace installed
too.

## How to run it

Node 24, the version in `.nvmrc` and CI (`nvm use`). Astro, which `site/` and `examples/emdash`
run, refuses Node older than 22.23.4; the cellb package itself runs on Node 22.13 or later.

cellb, at the root:

1. `pnpm install`
2. `cd packages/cellb && pnpm test`: the unit tests (`test/`), with P73 replaying the real
   `workerd serve`'s recordings, and the end-to-end tests (`e2e/`), which skip outside the interop
   environment (step 4: `CELLD_BIN`, a RustFS bucket).
3. `pnpm exec playwright test`: the Chromium end-to-end suite.
4. `pnpm run interop`: the interop suite (`workerd serve` and cellb on one bucket, and celld 0.6.3
   for older cellb's celld-format data). `scripts/interop-env.sh` downloads the pinned celld and
   RustFS releases and starts RustFS on `127.0.0.1:9200`.
5. `node packages/cellb/scripts/pack-check.mjs`: the package as it would be published.
6. The documentation site (`site/`), with the site kit from statewalker-knowledge:
   `npx -p @statewalker/site-astro sw-site dev site` serves it, `build site` writes it, and
   `check site` builds it and runs every page in Chromium (`site/README.md`).
7. `pnpm --filter @statewalker/cellb-sandbox dev`: CellB sandbox at `http://localhost:4321`.

`pnpm test` at the root runs every workspace's tests, and stops at the first one that fails.

The examples, in `examples/` (`pnpm install` there: they have their own lockfile):

1. `cd flue && pnpm test`: builds a Flue app with Flue's own Cloudflare build and runs it on cellb
   against a fake model endpoint; `pnpm test:browser` runs the same app in Chromium.
2. `cd agents && pnpm test`: pi and opencode, each in a Durable Object on cellb, against the fake
   model.
3. `cd emdash && pnpm test && pnpm test:browser`: EmDash built by Astro, on cellb in Node and as a
   static site in Chromium.
4. `cd astro-in-browser && pnpm test`: the in-browser builder on Node;
   `npx playwright test test/browser/emdash-in-browser.spec.ts` builds EmDash in a Chromium tab.
5. `cd lunora && pnpm test && pnpm test:browser && pnpm test:tck`: Lunora's todo-app on cellb in Node
   and Chromium, and Lunora's celld conformance suite on cellb.
6. `cd tesseract-ocr && pnpm fixtures && pnpm test`: Tesseract OCR and PDF conversion in Durable
   Objects on cellb in Node; `pnpm test:browser` builds it with `cellb build` and runs it in
   Chromium.

To try the examples on cellb as it is in this checkout, before a release: pack it
(`pnpm --dir packages/cellb pack`) and add to `examples/pnpm-workspace.yaml`
`overrides: { "@statewalker/cellb": "file:<the .tgz>" }`, then `pnpm install --no-frozen-lockfile`
in `examples/` (what the examples workflow does with `cellb: packed`; do not commit it).

## Why it is the way it is

- **One package, three entry points.** Callers differ by platform (isomorphic, Node, browser), not
  by internal module, so `@statewalker/cellb`, `/node` and `/browser` are the seams.
- **CI runs against the real runtimes.** The real `workerd serve` is the conformance judge: its
  recordings are replayed in every unit run (P73), and the interop workflow downloads RustFS and
  the pinned celld and runs the Node and Chromium interop suites on every pull request (cells
  moving between `workerd serve` and cellb on one bucket; celld 0.6.3, deprecated, for data an
  older cellb stored in celld's format). cellb's own checks (`ci.yml`: lint, typecheck, unit
  tests, the packed package) run there too, and gate the release.
- **Examples pin a released cellb.** They show cellb as its users get it, so they run on npm's
  `@statewalker/cellb`, not on this repository's sources: a cellb pull request does not wait on
  them, and an example breaks only by a release it moves to.
- **Examples run by hand, not on every change.** They are whole applications (EmDash built in a
  tab, Flue, pi, opencode) whose jobs take up to 45 minutes, so no push or pull request runs them.
  `examples.yml` runs them on request ("Run workflow", or `gh workflow run examples.yml`), on
  released cellb, or with `-f cellb=packed` on cellb as the chosen branch would publish it; run it
  before a release and after changing an example.
- **Each published example has a host of its own.** `examples-publish.yml` publishes EmDash's
  static build to https://emdash.cellb.dev and the in-browser builder to
  https://astro.cellb.dev, with https://examples.cellb.dev linking to both. Each
  one's ServiceWorker takes its whole origin (EmDash uses absolute `/_emdash/…` paths), so two on
  one host would replace each other.
- **Examples run offline.** Agent frameworks need a model; the examples point theirs at
  `@statewalker/fake-openai`, so CI needs no key and no network beyond the package registry.

## What will surprise you

- A green `pnpm test` outside the interop environment says nothing about sharing a bucket with
  `workerd serve` or celld: those end-to-end tests skip.
- **`[cellb] …: unhandled rejection in Worker code` lines on stderr** during the conformance run are
  expected: workerd's vendored Durable Object tests leave `assert.rejects(…)` unawaited. A Worker's
  unhandled rejection is its own, as on workerd and celld; cellb reports it there and keeps it from
  the test runner and the process.
- The opencode example's first load takes about half a minute: its SDK bundles to about 430,000
  lines.
