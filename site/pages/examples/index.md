---
title: Examples
description: Real applications on CellB, EmDash, Astro built in a tab, Flue, pi and opencode agents, Lunora and Tesseract OCR, in Node and in browsers.
tags: [examples]
---

# Examples

The examples are private apps in a workspace of their own (`examples/`) and use CellB as its users
do: `@statewalker/cellb` from npm, at a released range. Each runs in Node and, where it can, in
Chromium.

## EmDash, served from a tab

![EmDash's admin, running in a browser tab on CellB](../media/emdash-admin-in-tab.png)

EmDash, an Astro CMS built for Cloudflare, built by Astro and run on CellB in Node, and served as
static files to a browser, where CellB runs it in the tab. Try it at
[emdash.cellb.dev](https://emdash.cellb.dev). [Read more](/examples/emdash/).

## Astro, built in the tab

![EmDash built from its sources in a browser tab](../media/emdash-built-in-tab.png)

Astro apps, EmDash included, built from their sources in a browser tab and run there on CellB.
Try it at [astro.cellb.dev](https://astro.cellb.dev). [Read more](/examples/astro-in-browser/).

## More

| Example | What it shows |
|---|---|
| [Flue](/examples/flue/) | a Flue agent app (Cloudflare target, Agents SDK) on CellB, in Node and Chromium |
| [pi and opencode](/examples/agents/) | coding agents in Durable Objects on CellB, against a fake model |
| [Lunora](/examples/lunora/) | Lunora's todo-app, built for its celld target, and Lunora's celld conformance run on CellB |
| [Tesseract OCR](/examples/tesseract-ocr/) | OCR and PDF → PortableText in Durable Objects: wasm modules, alarms as a job queue, Worker Loader |

Every published example is listed on [examples.cellb.dev](https://examples.cellb.dev).
