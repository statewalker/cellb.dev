---
title: "Platform: tools as Durable Object apps"
description: Developer tools written as Durable Object apps on CellB, an ESM CDN, user code as ESM, a bundler, an Astro builder and notebooks, that run unchanged on Wrangler, celld and CellB.
tags: [platform]
---

The tools that turn sources into running apps are Durable Object apps themselves: a package store
that caches the npm registry, a CDN that serves npm packages as ES modules, a server that serves a
project's own files as ES modules, a bundler that turns a project into one Worker, an Astro
builder, and a notebook compiler. They are composed into one Worker, the
[platform](/platform/package/), which runs unchanged on Wrangler, on celld, on CellB in Node and on
CellB in a browser tab. What a tool builds runs on the same hosts.

| You want to | Use |
|---|---|
| Import npm packages in a page or a Worker with no install step and no third-party CDN at run time | the [ESM CDN](/platform/esm-cdn/): `/npm/browser/react` redirects to a pinned, immutable module |
| Run a TypeScript/TSX project in a browser as it is written: an editor, a playground, an agent writing code | user code as ESM: write files, take a snapshot, open `/p/<id>/s/<snapshot>/~/index.html` |
| Turn a project into one package: a download, a `no_bundle` wrangler project, a Worker Loader payload | the [bundler](/platform/bundler/): `POST /builds` with a ZIP |
| Build an Astro site (EmDash included) without Node or Vite | the [Astro builder](/platform/astro-builder/) |
| Publish Markdown or Observable Notebook Kit notebooks as live pages | [notebooks](/platform/notebooks/): `POST /nb/<site>/build` |

```sh
curl -L localhost:8787/npm/browser/react                       # the ESM CDN
curl 'localhost:8787/npm/browser/react-dom@19/client?graph'   # the modules to preload
(cd my-app && zip -r - .) | curl -X POST --data-binary @- localhost:8787/p/my-app/import
curl -X POST localhost:8787/p/my-app/snapshots                # → { base }: open ~/index.html
(cd my-worker && zip -r - .) | curl -X POST --data-binary @- localhost:8787/builds
```

## What they build

Each picture is recorded from the tool running on CellB.

### The ESM CDN

![A page importing d3 and React from the ESM CDN](../media/esm-cdn.png)

### User code as ESM

![A React and TypeScript tasks app served file by file from a snapshot](../media/user-code.png)

### The Astro builder

![An Astro SSR app built from its sources by the Astro builder](../media/astro.png)

### Notebooks

![A Markdown notebook compiled to a live page](../media/notebooks-markdown.png)

![An Observable notebook with Plot charts](../media/notebooks-plots.png)

## How they work

- **Every tool is a set of Durable Objects.** Each object keeps its files in its own SQLite through
  a FilesApi that stores blocks of at most 256 KiB, under Cloudflare's 2 MB value limit; objects
  are named by what they hold: one per npm package, one per project, one per build, one per
  notebook site.
- **Packages come from the package store.** A package is downloaded once per deployment.
- **Module by module, or one bundle.** The ESM CDN and user code transform one file at a time with
  `@statewalker/webrun-modules`; the bundler runs `@statewalker/webrun-bundler` on esbuild-wasm.
- **Builds are placed.** A small build runs in its `BuildJob` object. A build larger than
  `IN_OBJECT_BUILD_MAX_BYTES` is queued, and a Node runner
  (`packages/bundler/bin/webrun-build.ts --runner <origin>`) claims it, builds it with the same code
  and native esbuild, and uploads the output. Cloudflare's isolates have 128 MB, and EmDash's build
  needs far more. On hosts without that limit, EmDash builds inside the object too: about 35 s on
  the Node runner, against 87 to 146 s inside the object (87 s on CellB in Node, 102 s on celld,
  146 s on Wrangler). The details are in
  [the platform's placement of builds](../../../packages/platform/README.md#placement-of-builds).
- **Astro without Vite, wherever esbuild runs.** The [Astro builder](/platform/astro-builder/) is
  the in-browser builder of [Astro built in a tab](/examples/astro-in-browser/), made a package:
  `astro.config.mjs` and its integrations run, routes come from `src/pages` and the integrations,
  `.astro` files are compiled by compiler-rs as WebAssembly, and webrun-bundler builds the server
  and client bundles. workerd and celld refuse to evaluate code at run time, so there the whole
  build runs in a [Worker Loader](/services/dynamic-workers/) isolate, which also keeps the
  project's build-time code apart from the platform. CellB and browsers evaluate the config
  directly; a browser tab must be cross-origin isolated, for the compiler's shared memory.
- **One build per host.** The platform's `scripts/build.mjs` writes two folders: one for workerd
  and celld, with the WebAssembly as module imports, since those runtimes refuse to compile it from
  bytes, and one for CellB, with the WebAssembly embedded. `build:browser` turns the CellB folder
  into a static site that runs every tool in a tab: a host page, a ServiceWorker and a shard worker
  with SQLite on OPFS ([One build per host](../../../packages/platform/README.md#one-build-per-host)).

## What is checked

The end-to-end scripts start the platform on each host and check every tool on small and large
projects. They then run what was built on the same host and check its pages, its Durable Objects
and its hydration in Chromium.

| Check | Wrangler | celld | CellB, Node | CellB, Chromium tab |
|---|---|---|---|---|
| ESM CDN: react-dom, Observable Plot with d3 | yes | yes | yes | yes |
| User code as ESM: a React page renders | yes | yes | yes | yes |
| Bundler: a Hono app with a Durable Object, built and run | yes | yes | yes | built in the tab |
| Astro app built from its sources, run, island hydrated | yes | yes | yes | built in the tab |
| EmDash 1.7.1 built from its sources (240 routes): setup seeds D1, pages render | no: one client asset is over 25 MiB ([#404](https://github.com/statewalker/cellb.dev/issues/404)) | not run since 1.7.1 | yes | not tried |
| Notebooks compiled in the object, cells run | yes | yes | yes | yes |

The full table is in [the platform's results on each host](../../../packages/platform/README.md#results-on-each-host).
The demo apps are in [Apps built by the tools](/examples/platform-demos/), and each package's page
has its API: the [ESM CDN](/platform/esm-cdn/), the [bundler](/platform/bundler/), the
[Astro builder](/platform/astro-builder/), [notebooks](/platform/notebooks/), and the
[package store](/platform/platform-core/).

## Run it

```sh
pnpm install                                   # at the repository root
cd packages/platform
pnpm run build                                 # dist/platform/workerd and dist/platform/cellb
npx wrangler dev                               # on workerd, from the sources
npx tsx scripts/serve-cellb.mjs dist/platform/cellb --port 8793   # on CellB in Node
pnpm run build:browser && python3 -m http.server -d dist/browser 8080   # in a tab: open /__cellb/
npx tsx scripts/e2e.ts all                     # every check on Wrangler, celld and CellB in Node
pnpm run e2e:browser                           # the platform in a Chromium tab
```

## Containers

[Containers](/platform/containers/) (experimental) give a Durable Object `ctx.container`: WASIX
software in [Wasmer](https://docs.wasmer.io/runtime/js/) sandboxes, or Node-compatible tooling in
[Lifo](https://lifo.sh), in browsers and in Node. How many fit on a node, isolated pools, layered
files and Observable Framework in a container each have a page:
[Containers per node](/platform/containers/capacity/),
[Isolated container pools](/platform/containers/isolated-pools/),
[Layered container files](/platform/containers/layered-files/) and
[Observable Framework in containers](/platform/containers/observable-framework/).
