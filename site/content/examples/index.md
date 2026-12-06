---
title: Examples and demos
description: Live demos to open in your tab, apps tested on CellB, worked examples per area, and the scenarios CellB is checked against.
tags: [examples]
---

Everything that shows CellB at work, from what takes a click to what takes a read: live demos that
open in this browser, whole apps tested on CellB, a worked example for each tool and for
containers, and the scenarios CellB is checked against, each runnable here next to the recorded
answers.

The examples are private apps in a workspace of their own (`examples/`) and use CellB as its users
do: `@statewalker/cellb` from npm, at a released range. Each runs in Node and, where it can, in
Chromium.

## Try it now

These open and run in your browser; there is nothing to install. The containers demos need Chrome
or another Chromium-based browser.

### Whole apps in a tab

Cloudflare apps CellB did not write, and CellB's own sandbox. The tab runs the Worker, its Durable
Objects, D1, KV and R2; keep it open while you use the app.

![EmDash's admin, running in a browser tab on CellB](../media/emdash-admin-in-tab.png)

**[EmDash, served from a tab](https://emdash.cellb.dev/).** EmDash, the Astro CMS, as Astro builds
it for Cloudflare, unchanged. Run the setup wizard at `/_emdash/admin`, sign in with a passkey, and
write and publish posts; they stay in this browser. [How it is wired](/examples/emdash/).

![The host tab's build log: EmDash's 225 routes built in the browser](../media/emdash-built-in-tab.png)

**[Astro, built in the tab](https://astro.cellb.dev/).** An Astro app's sources built in the tab
(esbuild and Astro's compiler as WebAssembly, packages from the npm registry), then run there on
CellB: a small app in a few seconds, or EmDash in about 115 s the first time and 65–78 s after
(Chrome on a 4-CPU machine). [How it is wired](/examples/astro-in-browser/).

**[CellB sandbox: an app from your folder](https://cellb.dev/sandbox/app/).** Open a folder with a
Workers server (`wrangler.jsonc`, Hono, Durable Objects) and an HTML client in TS or React. The tab
compiles both, runs the server on CellB and previews the app, and reruns it when you save. Or try
the sample. Its source is
[`apps/sandbox`](https://github.com/statewalker/cellb.dev/tree/HEAD/apps/sandbox).

### Containers in a tab

Programs that are not JavaScript, next to the page: one demo per engine of
`@statewalker/cellb-containers`. [Containers in a tab](/examples/containers-demos/) says how they
are wired.

![The Python demo after a run: the script's output and the file it wrote back to the page](../media/python-1-run.png)

**[Python in Wasmer containers](https://containers.cellb.dev/python/)** (Wasmer). Run a Python
script against files from the page. Each run gets a fresh Python container (WASIX, from the Wasmer
registry) in a worker of its own, terminated after the run: it sees only its files at `/data`, and
has no network.

![The notebook demo after a live edit](../media/notebook-3-edited.png)

**[A notebook in Lifo containers](https://containers.cellb.dev/notebook/)** (Lifo). An Observable
Framework notebook, edited and previewed in the tab: a build container installs Framework with npm
through the page's network (about 30 s), then `observable preview` runs in a container with no
network, with live reload over a WebSocket into it.

### A Durable Object on this site

**[A Durable Object in your tab](/#try-it-in-this-tab).** The home page's `Counter`, Workers code as
written for Cloudflare, run in this browser on CellB, with SQLite WASM. No server answers its
requests. Its source is
[`apps/website/src/demo/counter`](https://github.com/statewalker/cellb.dev/tree/HEAD/apps/website/src/demo/counter).

## Apps tested on CellB

Whole applications CellB did not write, checked by their own end-to-end tests, locally and in CI,
rather than by recorded scenarios. Each page says how to run it.

| Example | What it shows |
|---|---|
| [EmDash (Astro CMS)](/examples/emdash/) | EmDash's Cloudflare build from static files: the setup wizard, passkeys, the editor and media, checked in Chromium. [Live demo](https://emdash.cellb.dev/) |
| [Astro built in a tab](/examples/astro-in-browser/) | Astro apps, EmDash among them, built from their sources in the browser and run there. [Live demo](https://astro.cellb.dev/) |
| [Flue](/examples/flue/) | a full Agents SDK app, built with Flue's own Cloudflare build, in Node and in Chromium; in Node, a second node finishes a conversation whose node stopped mid model call |
| [pi and opencode](/examples/agents/) | coding agents in Durable Objects, offline against a fake OpenAI-compatible model |
| [Lunora](/examples/lunora/) | Lunora's todo-app, built for its celld target, and Lunora's celld conformance run on CellB |
| [Tesseract OCR](/examples/tesseract-ocr/) | OCR and PDF → PortableText in Durable Objects: wasm modules, alarms as a job queue, Worker Loader |
| [Apps built by the tools](/examples/platform-demos/) | whole apps built with their own toolchains, then bundled or compiled by the platform, and run on Wrangler, celld and CellB |
| [A small Astro app](/examples/platform-astro/) | an Astro app built by the platform's Astro builder and run on CellB |
| [Containers in a tab](/examples/containers-demos/) | the two containers demos above: how the Python and notebook pages run their containers |

Every published example is listed on [examples.cellb.dev](https://examples.cellb.dev).

## By area

Worked examples of the parts of the platform, with the pages that explain them.

### Tools

The [platform](/platform/)'s tools, each with a working example run against the platform and
checked in Chromium.

| Tool | What it does |
|---|---|
| [ESM modules (CDN)](/platform/esm-cdn/) | npm packages as ES modules, from your own origin: import them from a page or a Worker with no install step and no third-party CDN |
| [User code as ESM](/platform/esm-cdn/) | a project's own TypeScript and TSX served to the browser as it is written: write files, take a snapshot, open the page |
| [Bundler for Durable Objects](/platform/bundler/) | a Workers project with its Durable Objects bundled into one module that Wrangler, celld and CellB run as they get it |
| [Astro builder](/platform/astro-builder/) | Astro sites built from their sources without Node or Vite, in a Durable Object or a browser tab, then run on any host |
| [Notebooks](/platform/notebooks/) | Markdown and Observable notebooks compiled to live pages inside a Durable Object, with their npm imports served next to them |

### Containers

Projects of `@statewalker/cellb-containers`: a container per Durable Object on Wasmer, a pool for
custom code, a FilesApi mounted into a container. The [Containers](/services/containers/) page
compares the two engines, Wasmer and Lifo.

| Project | What it shows |
|---|---|
| [`python`](https://github.com/statewalker/cellb.dev/tree/HEAD/packages/containers/examples/python) | a stdlib HTTP server per object (Wasmer) |
| [`php`](https://github.com/statewalker/cellb.dev/tree/HEAD/packages/containers/examples/php) | PHP's built-in server per object (Wasmer) |
| [`node`](https://github.com/statewalker/cellb.dev/tree/HEAD/packages/containers/examples/node) | `node:http` in wasmer/edgejs (Wasmer, JSPI) |
| [`pool`](https://github.com/statewalker/cellb.dev/tree/HEAD/packages/containers/examples/pool) | custom code on a pool, against each cell's own files |
| [`files`](https://github.com/statewalker/cellb.dev/tree/HEAD/packages/containers/examples/files) | a host FilesApi mounted into a container |

## Conformance scenarios

The scenarios CellB is tested with: a project and the requests sent to it. Each one ran on celld
(or workerd) and its answers were recorded. On each scenario's page you can run the same project on
CellB in this tab and compare the answers line by line. They are all listed in
[Conformance examples](/examples/conformance/), grouped as celld's examples, CellB's probe projects
and workerd's tests.
