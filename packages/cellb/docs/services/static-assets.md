# Static assets

`assets.directory` in the wrangler file serves files before the Worker runs, or instead of a
Worker. The asset server answers as `workerd serve` does: it is a port of workerd's own router
(`src/rust/assets-router`, itself ported from Cloudflare's workers-sdk). A project may have
`assets` and no `main`.

```jsonc
{
  "name": "static-assets",
  "compatibility_date": "2026-01-01",
  "assets": { "directory": "./public" }
}
```

This is celld's `static-assets` example ([conformance/celld-examples/static-assets](../../conformance/celld-examples/static-assets/wrangler.jsonc)),
copied unchanged and run by the conformance suite on Node and in Chromium.

## What the asset server does

- `run_worker_first` sends every request (`true`) or the matching ones (rules, `!/…` for
  exceptions) to the Worker first; the rules are checked when the project loads, with workerd's
  messages. `assets.binding` exposes the assets alone to the Worker as `env.ASSETS`, whatever
  `run_worker_first` says. Its `fetch()` follows the assets' redirects, as a Fetcher's does
  ([Workers](workers.md)): `env.ASSETS.fetch("http://x/dir")` gives the `200` of `/dir/`
  (`redirected: true`), and with `redirect: "manual"` the `307`.
- `_redirects` rules apply first (a 301, 302, 303, 307 or 308 to `Location`, 200 as a rewrite,
  `*` captured as `:splat`, `:name` placeholders); `_headers` rules (`! name` unsets) apply to
  every answer of the assets: files, redirects, 404s and 405s. Invalid lines are skipped with
  workerd's warnings, which go where `workerd serve` prints them: the host's log (stderr on
  Node, `console.warn` in a browser, or the host's `log` option), as
  `service <name>-assets: <warning>`, never the Worker's console or its Tail Workers.
- `.assetsignore` hides files; `_headers`, `_redirects` and `.assetsignore` are never served.
  `cellb build` leaves the hidden files out of the folder it writes, as `wrangler deploy` does not
  upload them.
- `html_handling` defaults to `auto-trailing-slash` and redirects with a 307 to the canonical path;
  `force-trailing-slash`, `drop-trailing-slash` and `none` are supported too, and `base_path`
  serves the directory below a path.
- `not_found_handling` (`single-page-application` or `404-page`): with a Worker and no
  `run_worker_first` rules it answers only navigation requests (`Sec-Fetch-Mode: navigate`,
  compatibility flag `assets_navigation_prefers_asset_serving`, on from 2025-04-01); with rules,
  or without a Worker, it answers every miss. Behind a ServiceWorker, the page's request's
  `mode` and `destination` reach the router as the `Sec-Fetch-Mode` and `Sec-Fetch-Dest` a
  browser sends on the wire, so a navigation is one there too.
- `/cdn-cgi/` is no special path, as on `workerd serve`: an asset under it is served, anything
  else goes to the Worker or `not_found_handling` like any other path (on Cloudflare the edge
  answers `/cdn-cgi/` before Workers; workerd serve has no edge).
- No debug header: workerd's router adds Miniflare's `X-Mf-Additional-Response-Log` only when
  its config says `debug`, which Miniflare sets and `workerd serve` never does.
- A method other than `GET` and `HEAD` on an asset is a 405; a miss is a 404 with an empty body.
- A file carries workerd's strong ETag, `"<hash of its path>-<size>-<mtime in ns>"` in hex (the
  path hashed as Rust's `DefaultHasher` does, the mtime from the file on Node, from the FilesApi's
  milliseconds in a browser), `If-None-Match` (strong or weak) gives a 304, and `Cache-Control`
  is `public, max-age=0, must-revalidate` unless the request has `Authorization` or `Range`. A
  `Range` request gets the whole file with status 200, as on workerd. `Content-Type` comes from
  the extension (`.md` is `text/markdown; charset=utf-8`); an unknown one gets none.
- A `cellb build` folder's assets keep their source files' times: `cellb.json` records each one's
  mtime in ns (`modified`), and the folder's assets take it whatever reads them (HTTP, a FilesApi,
  Node's disk) in place of the copy's own, so a folder gives the ETags `workerd serve` gives on
  the project's sources, wherever it is served from.

## Where CellB differs from workerd serve

| Request | workerd serve | CellB |
|---|---|---|
| A file's `ETag` when CellB has no modification time for it (assets given as bytes alone; a folder an older `cellb build` wrote, with no times in its `cellb.json`, loaded over HTTP: rebuild it) | — | the SHA-256 of the bytes |
| A raw request target with `/cdn-cgi\` (a client that sends it as is: `curl --path-as-is`; a browser turns it into `/cdn-cgi/` itself) | a 307 to the parsed URL | routed as the parsed URL at once: CellB's HTTP servers parse the target into a `Request`, whose URL has no backslashes left |

## How it is checked

celld's `static-assets` example and CellB's `assets-api`, `assets-drop`, `assets-force` and
`assets-routing` (`/cdn-cgi/`, navigations, the warnings in the host's log) projects are judged by `workerd serve`'s recordings (`judge: "workerd-serve"`), on Node and in
Chromium; `test/p08c-assets.test.ts` covers the rest of the router, and
`test/p274-built-asset-etags.test.ts` a `cellb build` folder's ETags, over HTTP, from a FilesApi
and from Node's disk, with the recordings replayed on folders built at the corpus's time.
