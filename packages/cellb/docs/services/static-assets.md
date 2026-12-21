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
  `run_worker_first` says.
- `_redirects` rules apply first (a 301, 302, 303, 307 or 308 to `Location`, 200 as a rewrite,
  `*` captured as `:splat`, `:name` placeholders); `_headers` rules (`! name` unsets) apply to
  every answer of the assets: files, redirects, 404s and 405s. Invalid lines are skipped with
  workerd's warnings.
- `.assetsignore` hides files; `_headers`, `_redirects` and `.assetsignore` are never served.
- `html_handling` defaults to `auto-trailing-slash` and redirects with a 307 to the canonical path;
  `force-trailing-slash`, `drop-trailing-slash` and `none` are supported too, and `base_path`
  serves the directory below a path.
- `not_found_handling` (`single-page-application` or `404-page`): with a Worker and no
  `run_worker_first` rules it answers only navigation requests (`Sec-Fetch-Mode: navigate`,
  compatibility flag `assets_navigation_prefers_asset_serving`, on from 2025-04-01); with rules,
  or without a Worker, it answers every miss.
- A method other than `GET` and `HEAD` on an asset is a 405; a miss is a 404 with an empty body.
- A file carries workerd's strong ETag, `"<hash of its path>-<size>-<mtime in ns>"` in hex (the
  path hashed as Rust's `DefaultHasher` does, the mtime from the file on Node, from the FilesApi's
  milliseconds in a browser), `If-None-Match` (strong or weak) gives a 304, and `Cache-Control`
  is `public, max-age=0, must-revalidate` unless the request has `Authorization` or `Range`. A
  `Range` request gets the whole file with status 200, as on workerd. `Content-Type` comes from
  the extension (`.md` is `text/markdown; charset=utf-8`); an unknown one gets none.

## Where CellB differs from workerd serve

| Request | workerd serve | CellB |
|---|---|---|
| A file's `ETag` without a modification time (a `cellb build` folder loaded over HTTP) | — | the SHA-256 of the bytes |
| A path with `/cdn-cgi\` | a redirect | not seen: a `Request`'s URL has its backslashes turned into slashes |

## How it is checked

celld's `static-assets` example and CellB's `assets-api`, `assets-drop` and `assets-force`
projects are judged by `workerd serve`'s recordings (`judge: "workerd-serve"`), on Node and in
Chromium; `test/p08c-assets.test.ts` covers the rest of the router.
