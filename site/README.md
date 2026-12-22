# cellb.dev

The documentation site of CellB, at **https://cellb.dev**: `@statewalker/cellb-docs`, built by the
statewalker site kit, [`@statewalker/site-astro`](https://www.npmjs.com/package/@statewalker/site-astro)
(`sw-site`). `site.json` says what the site holds (navigation, the repository's Markdown files it
renders as pages, generators, redirects); `content/` holds the pages written for the site,
`design/` cellb.dev's look, `lib/` the site's own modules.

```sh
pnpm install                                              # at the repository root
npx -p @statewalker/site-astro sw-site dev site           # serve with live reload
npx -p @statewalker/site-astro sw-site check site         # build, then run every page in Chromium
pnpm --filter @statewalker/cellb-docs examples            # rebuild the conformance examples' data
```

## What the site builds itself

| Path | What |
| --- | --- |
| `lib/demo/counter/project/` | The home page's Durable Object (`increment`, `decrement`, `reset`, `get`), shown on the home and concepts pages and run there on CellB with SQLite WASM; valid for workerd as it is |
| `lib/demo/counter/tabs.ts`, `cards.ts` | The home page's live cards: one tab of the site (a Web Lock's holder) runs the counter, its commits logged to a celld bucket in IndexedDB, so the counts outlive a reload; the other tabs reach it over a BroadcastChannel, and every tab's cards follow every change. `lib/check.ts` presses the buttons in two tabs and reloads |
| `scripts/build-examples.ts` | Precompiles the conformance projects of `packages/cellb/conformance` into `.cache/examples/` (gitignored): `examples.json` (sources, requests and recorded answers), `built/<project>/` (each project as `cellb build` writes it) and `vendor/sqlite-vec/`. Run with tsx; the generator runs it when `examples.json` is missing, so remove `.cache/examples/` after changing the conformance projects |
| `lib/conformance-pages.ts` | A generator (`site.json` `generators`): one page per scenario (`/compatibility/conformance/<name>/`) and the index (`/compatibility/conformance/examples/`; the old `/examples/…` URLs redirect there), from `.cache/examples/`, whose `built/` and `vendor/` it serves |
| `lib/conformance-run.ts`, `lib/examples/` | Each scenario page's "Run it in this tab": a Dedicated Worker (`examples/run-worker.ts`) loads the built project with `loadProject`, runs the scenario on CellB with the options of the Chromium conformance runs (`packages/cellb/e2e-browser/pages/projects/run-project.ts`: workerd's format for a scenario judged by `workerd serve`) and compares the answers with the recorded ones |
| `lib/check.ts` | What `sw-site check` does on each scenario page: it presses Run and fails unless every answer is the recorded one (a known difference only has to run) |
| `lib/api.ts` | The API reference pages (the kit's `apiReference`), and a sidebar item per entry point |

## Publishing

`.github/workflows/site.yml` calls statewalker/statewalker-ci's reusable `site.yml`: it builds and
checks the site on every pull request (with a preview), and publishes it from `main` to the
httpeers static-site host under `cellb.dev`, with the `site-publish` environment's `SITES_S3_*`
key. That key must be allowed to write the `cellb.dev/` prefix of the `sites` bucket.

The httpeers host serves a site from a first-level prefix of the `sites` bucket on
`https://s3.httpeers.net` (S3 on RustFS) named after its domain, for `Host: <domain>`, at once
(old files for up to 60 s). It follows the build's `_redirects` (from `site.json` `redirects`,
the first matching rule wins, and a redirect wins over a file of the build) and `_headers`.

### Domains

| Host | What | Published by |
| --- | --- | --- |
| `cellb.dev` | this site | `site.yml` (`site-publish` environment, `SITES_S3_*`) |
| `sandbox.cellb.dev` | CellB sandbox (`apps/sandbox`) | `sandbox.yml` (`HTTPEERS_S3_*`) |
| `examples.cellb.dev` | the examples' landing page | `examples-publish.yml` (`HTTPEERS_S3_*`) |
| `emdash.cellb.dev` | EmDash, served from a tab | `examples-publish.yml` |
| `astro.cellb.dev` | Astro (and EmDash) built in the tab | `examples-publish.yml` |
| `containers.cellb.dev` | both containers demos (the Lifo notebook runs npm code: an origin of its own) | `examples-publish.yml` |

The site sends the old paths of these apps to their hosts (`/sandbox/…` to sandbox.cellb.dev,
`/demos/containers/…` to containers.cellb.dev), and serves the old home page's ServiceWorker
script (`/cellb-demo-sw.js`) as a worker that unregisters itself. The old sandbox's worker
(`/sandbox/app/sw-worker.js`) cannot be replaced that way, since the host redirects that path
before it looks for a file; it only passes requests through, so the redirect still reaches
sandbox.cellb.dev.

The apps are subdomains, not paths of cellb.dev: EmDash, the Astro builder and the sandbox take
their whole origin (a ServiceWorker at `/`, absolute paths, cookies with `Path=/`), and a demo
that runs code from npm must not share another app's storage (the sandbox can keep an API key).
Each subdomain is its own origin (its own storage, ServiceWorkers and permissions); they are one
*site* for the browser, which matters only for cookies set with `Domain=cellb.dev`, which nothing
here sets.

What the server has, and what a new name needs:

- **DNS** (Gandi): `cellb.dev` and a wildcard `*.cellb.dev`, both an A record to the httpeers
  server (163.172.46.87). No record is needed for a new host.
- **Certificates** (Caddy, in statewalker/httpeers `deploy/Caddyfile`): `cellb.dev` and
  `*.cellb.dev`, both in front of the sites host. A wildcard certificate covers one level only:
  `emdash.cellb.dev` yes, `emdash.s.cellb.dev` no.
- **The publishing key** must be allowed to write the host's prefix.

### The `HTTPEERS_S3_*` key

`sandbox.yml` and `examples-publish.yml` publish with the repository secrets
`HTTPEERS_S3_ACCESS_KEY_ID` and `HTTPEERS_S3_SECRET_ACCESS_KEY`: a RustFS user (`cellb-site`)
whose policy allows `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` and `s3:ListBucket` on its
hosts' prefixes only. Do not use the pair in `/opt/httpeers/.env` on the httpeers server: that
pair is RustFS's own, kept in that one file (statewalker/httpeers `tools/publish/README.md`), and
it can rewrite or delete every site in the bucket.

`.github/scripts/setup-publish-secrets.sh` makes that key: it reads the root pair over ssh
(`kotelnikov@163.172.46.87`, `HTTPEERS_SSH` to change), creates or re-keys the user with
RustFS's own client (`rc admin`, in a `rustfs/rc` container) with a policy on `SITE_DOMAINS`
(sandbox.cellb.dev, the examples' four hosts, and the `cellb-<name>.httpeers.net` hosts they
moved from, which now serve redirects), checks the new pair can write and delete under
`sites/<domain>/.site/`, and sets the two secrets with `gh`. Running it again rotates the key. If
it stops at `rc admin`, RustFS refused the admin call; nothing was set on GitHub.

Without the secrets those workflows build and test, and note that they did not publish.
