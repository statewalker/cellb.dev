# Astro built in a browser tab

`@statewalker/astro-in-browser-example`: an Astro SSR app built from its sources **inside a browser tab** and run there on CellB. Astro's
compiler and esbuild run as WebAssembly, packages come from the npm registry, and the built Worker
runs in CellB's shards with its Durable Objects on CellB's LTX storage. Two apps are built this way,
a small Astro app (`app/`) and [EmDash](https://github.com/emdash-cms/emdash)'s `blog-cloudflare`
template
(`../emdash`, EmDash 1.7.1), which brings `astro.config.mjs`, its integrations, 240 routes, React islands, D1,
R2, KV and a cron trigger. The same builder runs on Node, and its output runs on CellB in Node too.
The package is private, since it is a test of CellB and of webrun-bundler and not a library.

**Live demo: <https://astro.cellb.dev>**: pick the small app or EmDash, and the tab
builds it and runs it. EmDash built ahead of time and served from static files:
<https://emdash.cellb.dev> ([emdash](../emdash/README.md)).

## How it fits together

```
host tab (browser/host.ts, emdash.html or index.html)
 ├─ ServiceWorker (browser/sw.ts): COOP/COEP headers (SharedArrayBuffer), routes the origin to the
 │    project's shards (installProjectRouter)
 ├─ package store: a Durable Object project on CellB (src/pkgstore/worker.js), on the LTX storage
 │    (bucket: { ltx: "pkgstore-ltx" }); packs in 256 KiB deflated blocks, served by range
 ├─ builder worker (browser/builder-worker.ts)
 │    ├─ download workers: fetch a package from the registry, pack it, PUT it to the store
 │    ├─ Astro's compiler (compiler-rs, WebAssembly, from npm)
 │    ├─ esbuild-wasm in a worker of its own, restarted after each large bundle
 │    └─ src/builder: astro.config.mjs and its integrations, routes, virtual modules, the server
 │       bundle (ONE Worker module) and the client bundles
 └─ site shard (browser/shard-worker.ts): the built Worker on CellB, its Durable Objects (D1, KV,
      R2 included) on the LTX storage (bucket: { ltx: "<app>-ltx" })
```

- **Packages** go through the package store by default. A missing package is downloaded once,
  and the build's lock (`/locks/<app>.json`) lets the next build prefetch every package from the
  store without downloading anything. `?memory` keeps them in the builder's memory instead, fetched
  from the
  registry on every build.
- **Cleaning the package cache.** The host page's *Package cache* panel shows what the store
  holds and, once a build is over, cleans it (then rebuilds, unless *rebuild after* is unticked):
  *Remove unused packages* keeps only the packages some build's lock names (after an update of
  EmDash or Astro, the old versions go); *Forget the locks* removes the locks and the version
  index, so the next build resolves every version again from the registry and records a new
  lock; *Clear the package cache* removes every package, so the next build downloads them all.
  The same operations are the store's routes (`GET …/admin/stats`, `POST …/admin/prune`,
  `POST …/admin/forget`, `POST …/admin/clear[?prefix=…]`, `DELETE …/files/<path>`), and
  `await __packageCache("prune")` in the page's console. A build holds a lease on the store
  (`…/admin/lease`, renewed every 15 s, lapsing after 60 s), and a clean-up is refused while one
  is held, in this tab or another: the small app and EmDash share the store. Freed
  space is reused by later packages; the store's database file does not shrink.
- **The project's own Worker entry.** When `wrangler.jsonc` names a `main` (EmDash's
  `src/worker.ts`, with `scheduled()` for its cron trigger and `PluginBridge`), it is the bundle's
  entry,
  with `@astrojs/cloudflare/entrypoints/server` and `astro/app/entrypoint` backed by the build's
  app.
- **Memory.** esbuild's WebAssembly memory grows during a bundle and is released only with its
  worker, so the builder restarts it after the server bundle and after the client bundles. When no
  output source map is asked for, webrun-bundler does not inline the packages' own maps, which
  takes EmDash's server bundle from 58.9 MB to 27.0 MB of input. The server bundle is minified, with
  names kept.
- **Cells on LTX files.** Each Durable Object is a SQLite database read page by page from its LTX
  files in OPFS through a store worker (CellB's `bucket: { ltx }`; see
  [Running in a browser](../../packages/cellb/docs/browser-host.md)).

## How to use it

`@statewalker/webrun-bundler` and CellB come from npm, like the other packages:

```
pnpm --dir .. install          # the examples' workspace (examples/)
pnpm dev:browser              # Vite; open http://localhost:<port>/__cellb/emdash.html (or /__cellb/)
pnpm test                     # the builder on Node: the small app, EmDash's config and build
pnpm test:browser             # every Playwright spec in test/browser (long; see below)
pnpm build:static             # the host pages as static files, in dist/static
pnpm serve:static             # python3 -m http.server on 127.0.0.1:8080
STATIC=1 pnpm exec playwright test test/browser/build-in-browser.spec.ts   # a spec on dist/static
```

The static build is what https://astro.cellb.dev serves: the chooser,
`/__cellb/start.html`, links to the two host pages (`/__cellb/` for the small app,
`/__cellb/emdash.html` for EmDash), each app's sources are files under `/__cellb/<app>-src/`, and
the ServiceWorker is one file, `/cellb-sw.js` (`browser/vite.sw.config.ts`). Both apps run at the
origin's root, so building one replaces the other.

- **Saved builds.** Each app's last build (the Worker bundle and its client assets) is saved in
  the origin's private file system (`browser/builds.ts`: `cellb-builds/<app>/` in OPFS) and stays
  until the app is built again. Opening a host page runs its saved build in seconds, without
  compiling; *Rebuild* (`?rebuild`) compiles the sources again and replaces it. A saved build of
  another `BUILD_FORMAT` (a host that changed) is not used. Each app's data (its Durable Objects
  on the LTX storage) stays too, across launches and rebuilds.
- **The chooser**, `/__cellb/start.html`, lists both apps with their saved builds: *Launch* runs
  the saved build (or compiles it when there is none), *Rebuild* compiles it again. One app runs
  at a time at `/`: launching the other replaces it, in the same tab.
- **`/` is the running app** while a tab runs it; the chooser stays at `/__cellb/start.html`, and
  each host page links to it (*Choose another app*). A first visit to `/` (no ServiceWorker yet)
  forwards to the chooser. When no tab runs the app, the ServiceWorker sends a visit to any of
  its paths to the chooser with the path as `?next=` (only a path of this origin is passed on:
  `browser/next-path.ts`), and the host page picked from it links to that path once it runs.
- **Progress.** While an app is built, the host page shows its stage, a progress bar and the
  time spent, above the build's log. The stages are read from the build's log, weighted as a
  cold EmDash build; within the two bundle stages, the longest, the bar moves by the modules
  esbuild has loaded so far (a plugin first in the chain counts them) against what the app's
  last build loaded (saved with the build), or a measured default. Cold builds also count the
  packages downloaded.

`?memory` on the page keeps packages in memory; `?pools` puts the site's cells in CellB's OPFS
pools instead of the LTX storage. Network access to registry.npmjs.org is needed.

| Spec (`test/browser/`) | What it proves |
|---|---|
| `build-in-browser.spec.ts` | the small app is built in the tab (in about 5 s) and served by CellB |
| `emdash-in-browser.spec.ts` | EmDash is built in the tab through the package store (about 320 downloads cold, then none after a reload), run on the LTX storage and seeded; its pages and hydrated admin render, and it is exported as a ZIP and served from disk. `EMDASH_STORE=0` keeps packages in memory, and `EMDASH_HEAP=1` reports the memory of every realm. The spec fails on skipped component scripts, unsupported configuration and LTX store failures |
| `emdash-admin-in-browser.spec.ts` | on the build made in the tab, runs EmDash's setup wizard, creates a passkey account and publishes a post with a featured image in R2; reads the post back after a reload of the host tab (a new build); checks that a second host tab takes the shard over when the first closes |
| `start-page.spec.ts` | saved builds and the chooser: the first launch compiles (with its progress) and saves the build; the chooser lists it, stays reachable while the site runs and is where a visit lands once no tab runs it; *Launch* runs the saved build without compiling and links to the path asked for; a reload runs it too; *Rebuild* compiles again. Only a path of this origin is passed on as `?next=` |
| `package-cache.spec.ts` | the package cache's clean-up: the small app built through the store, a stray pack pruned, the lock forgotten, the store cleared, and a rebuild that downloads every package again |
| `pkgstore-probe.spec.ts` | the package store alone, then under concurrent 5–20 MB PUTs, ranged GETs and compaction, with an integrity pass (`PKGSTORE_PACKS=80 PKGSTORE_CONCURRENCY=8` goes past the context's storage, and then only PUTs may fail) |
| `cells-lab`, `*-probe` | a lab of the storage choices for shards, and probes (see each file's header). The labs of CellB's storage internals (`ltx-lab`, `sqlite-lab`) are in `packages/cellb/e2e-browser/probes` |

On Node: `npx tsx scripts/trace-build.mts emdash` builds EmDash with the builder and writes a trace
(`traces/emdash/`); `npx tsx scripts/run-node.mts` then runs that bundle on CellB in Node with D1,
R2 and KV, and checks that its cron trigger runs `scheduled()`.

## Measurements

On a 4-CPU machine with Chrome for Testing 158 (`emdash-in-browser.spec.ts`, EmDash 1.7.1: 240 routes,
3,232 inputs, a 26.5 MB Worker; one run each, 2026-12-08):

| | cold | warm |
|---|---|---|
| EmDash through the package store | ~79 s | ~54 s |
| EmDash, packages in memory | ~48 s | |

The renderer process peaks at about 2.0 GB, during the server bundle. Under a cgroup memory limit
on everything (Chromium, the Vite dev server, the test runner) the spec passes at 3 GB and the tab
crashes at 2.5 GB.

## What will surprise you

- **`Error processing $media https://images.unsplash.com/…`** appears without network access to
  Unsplash. The template's seed downloads its sample images, and the posts are created without
  them.
- **"Owner of cell shard 0 was lost"** is the answer to a request in flight when the tab running
  the shard closes. Another host tab takes the shard over, and a reload succeeds.
- **The first build in a fresh browser is the slow one**, because every package is downloaded and
  stored.
  Clearing the site's storage clears the package store too.
- **Sandboxed plugins are off**, as in the template (`worker_loaders` is commented out).
- **`Set siteUrl or EMDASH_SITE_URL before running production setup`** from EmDash's setup, on
  the static build only, means the built Worker saw no `vars` in `process.env`. A Vite production
  build rewrites `globalThis.process.env` to `{}`, which empties CellB's
  `Object.assign(globalThis.process.env, vars)` in the shard worker; `browser/vite.config.ts`
  defines it back to itself for `vite build` only (the dev server does not rewrite it, and its
  client evaluates every define in the host page and its workers, which have no `process` yet).
- **`Could not resolve "…": Failed to fetch`** in a cold build is a download from the npm
  registry that failed. Building again downloads only the packages still missing.
- **`LinkError: … "napi_create_async_work": function import requires a callable`** when Astro's
  compiler loads means `@napi-rs/wasm-runtime` got emnapi 2 (a beta), whose imports the compiler's
  WebAssembly does not match. The runtime's peer range admits `2.0.0-beta.*`, and pnpm reuses the
  one rolldown (in Vite) brings, so `package.json` names `@emnapi/core` and `@emnapi/runtime` 1.11.3,
  as `packages/astro-builder` does.

## License

MIT
