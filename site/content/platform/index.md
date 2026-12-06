---
title: Platform
description: Developer tools written as Durable Object apps on CellB, an ESM CDN, user code as ESM, a bundler, an Astro builder and notebooks, that run unchanged on Wrangler, celld and CellB.
tags: [platform]
---

# Platform: tools as Durable Object apps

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

[Containers](/platform/containers/) (experimental) give `ctx.container` on Wasmer sandboxes in
browsers and Node.
