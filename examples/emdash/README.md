# EmDash on CellB

`@statewalker/emdash-example`: [EmDash](https://github.com/emdash-cms/emdash), the Astro CMS, as its `blog-cloudflare` template
builds it for Cloudflare, run unchanged on CellB: in Node, and entirely in a browser tab served by
any static file server. The package is private, since it is a test of CellB and not a library.

**Live demo: <https://emdash.cellb.dev>**, EmDash served from static files and run in your
tab. The same app built from its sources in the tab: <https://astro.cellb.dev>
([astro-in-browser](../astro-in-browser/README.md)).

**Versions:** EmDash 1.7.1 (`emdash`, `@emdash-cms/cloudflare`), Astro 7.4.14 with
`@astrojs/cloudflare` 14.4.10 (whose Vite plugin needs wrangler 4.171 or later), on CellB 0.22 (`~0.22.0`, from npm). EmDash 1.7.1's build declares the
Images binding (below); CellB provides it from the release after 0.22.0, so until that release
this example runs on CellB as this checkout would publish it (`examples.yml` with
`cellb: packed`).

## Why it exists

EmDash is a large, real Cloudflare app that CellB did not write. It is Astro's Cloudflare adapter
output with D1 (Kysely, multi-statement triggers), KV sessions, R2 media, a cron trigger, static assets,
the Images binding (`env.IMAGES`, behind Astro's `/_image` endpoint), cookies and passkeys, `waitUntil` from `cloudflare:workers`, a top-level `await`, and
`node:module`/`node:crypto` in its dependencies. Running it exposed gaps in CellB around these,
which have since been closed.

This example takes Astro's own build output. [Astro built in a tab](../astro-in-browser)
instead builds the same template from these sources inside a browser tab, and its spec
`emdash-admin-in-browser.spec.ts` drives the same admin flow
(`test/static/admin-flow.ts`, shared) on that build.

## How to use it

```
pnpm install              # in examples/ (their own workspace; CellB from npm); needs network
pnpm test                 # astro build, then vitest (Node)
pnpm build:static         # astro build, the browser bundle, the static site in dist/static
pnpm serve:static         # python3 -m http.server on 127.0.0.1:8080
pnpm test:browser         # build:static, then Playwright in Chromium against a file server
pnpm test:workerd         # astro build, then Playwright against `wrangler dev` (workerd): admin flow, members
pnpm dev:browser          # builds the app and its ServiceWorker, then the host page under Vite
```

Astro needs Node.js 22.23.4 or later (`engines`); the repository's `.nvmrc` and CI use Node 24.
The static build is published at https://emdash.cellb.dev by
`.github/workflows/examples-publish.yml`, which is run by hand.

Open `http://127.0.0.1:8080/` (`serve:static`) or the URL Vite prints (`dev:browser`,
`http://localhost:5173/__cellb/` by default). The first visit loads the host page (`/__cellb/`),
which starts the site. Every other path of the origin is then the EmDash site, and
`/_emdash/admin` is its setup wizard. Keep the host tab open while you use the site.

Under `dev:browser` only the host page and its shard worker come from Vite's sources. The app
(`dist/server`, `dist/browser`, `dist/client`) and the ServiceWorker (`dist/static/cellb-sw.js`)
are built once when it starts, so a change to them needs a restart. The ServiceWorker is always
the bundled file at `/cellb-sw.js`, because a module ServiceWorker cannot run Vite's dev modules,
which use dynamic `import()`. It fails with `ServiceWorker cannot be started`.

## Examples

`test/emdash-on-cellb.test.ts` proves in Node that the build loads with nothing in
`unsupported`, that EmDash's setup endpoint applies the template's seed to D1 in its budgeted
steps, and that the home page, a seeded post and the RSS feed render.

What `test/static/emdash-static.spec.ts` proves in Chromium, with `dist/static` behind Python's
`http.server`:

1. The host tab loads the files and starts the site. Then the file server is **stopped**.
2. EmDash's setup wizard runs (seed into D1), an account is created with a passkey (Chromium's
   virtual authenticator), and its session cookie signs the admin in.
3. A post is written in the editor, a featured image is uploaded to R2 through the media library,
   and the post is saved and published.
4. The home page, the post (with its image read back from R2) and the posts list render. The
   post's image comes through Astro's `/_image` endpoint, which resizes the uploaded PNG and
   re-encodes it to WebP with the Images binding (on `OffscreenCanvas` in the tab). No request
   reached the file server, and the shard logged no error.
5. With the file server back, the host tab is closed and the site is reopened at `/`. The
   ServiceWorker sends it to the host page (`/__cellb/?next=/`), and the post is read back from
   OPFS.

Screenshots of each step go to `screenshots/static/`.

`test/workerd/emdash-workerd.spec.ts` runs the same build on Cloudflare's own runtime, the
reference CellB is held to: `wrangler dev --config dist/server/wrangler.json` serves it on workerd,
with D1, KV and R2 from Miniflare in a temporary `--persist-to` directory. The same admin flow
(`test/static/admin-flow.ts`) runs against it, wrangler logs no uncaught error, and after
wrangler is restarted on that directory the post and its image are read back. Screenshots go to
`screenshots/workerd/`. To try the site by hand: `pnpm build`, then
`pnpm exec wrangler dev --config dist/server/wrangler.json` and open `/_emdash/admin`.

## Members' sections

The site has sections that only some members can read, as an association's site would: a board
section and a volunteers' section. EmDash has logins but no member groups. Its roles (Subscriber,
Contributor, Author, Editor, Admin) are a ladder of editing rights, so the groups are kept in the
site, and EmDash only provides the login.

- **Every member is a Subscriber**, invited from the admin (or let in through an allowed email
  domain). The member accepts the invite with a passkey and logs in on EmDash's login page.
- **Each member's groups are in the `members` collection** (seed): a name, the email the member
  logs in with, and the groups as checkboxes. Editors manage them in the admin like any other
  content. Only published entries count.
- **Each section is a collection with its own URL prefix**: `board_docs` under
  `/members/board/`, `volunteer_docs` under `/members/volunteers/`
  (`src/members/access.ts`, `src/pages/members/`). Neither turns on EmDash's search or SEO, so
  neither appears in search, the sitemap or the feed.
- **`src/middleware.ts` makes every check**, after EmDash's own middleware has set
  `locals.user`. `/members/` needs a login (anonymous visitors are sent to the login page,
  which brings them back). A section needs one of its groups (otherwise 403 and
  `src/pages/no-access.astro`). These pages are `private, no-store` and never put in Astro's cache.
  Staff (Contributor and above) read every section, as they can in the admin.
- **Members get no EmDash API but logging in, comments, media files and search.** EmDash lets
  any logged-in user read every published entry of every collection through
  `/_emdash/api/content/…`, which would give a member the other groups' sections and the list of
  members. A member who opens the admin is sent to `/members/`.

`test/workerd/members-workerd.spec.ts` proves it on workerd. An admin sets the site up, lists
Alice (board), Bob (volunteers) and Carol (no group), and invites them. Each accepts with a
passkey of their own. The test then tries every way in, as an anonymous visitor, as each member
and as the admin: the section pages, EmDash's content API, the admin, search, the sitemap and the
feed. Finally Alice logs out, follows a link to a board document, logs in, and lands on it.
Without the API block, Alice reads the board's documents through the content API and the test
fails. Screenshots go to `screenshots/members/`.

What it does not do yet:

- **Files uploaded to EmDash's media library are public to anyone with the link**
  (`/_emdash/api/media/file/…`). A section's private files need a route of its own that checks the
  group and reads them from R2.
- **Members cannot manage their passkeys in the admin**, since the admin is closed to them.
  EmDash's `/_emdash/api/auth/…` stays open to them, so a page of the site can offer that.
- **The members' check has run on workerd only.** CellB runs the same build in its tests above,
  but not this spec.

## Internals

### The static site (`scripts/build-static.mjs`)

| Path | What |
|---|---|
| `/index.html` | sends a first visit to the host page |
| `/cellb-sw.js` | the ServiceWorker (`browser/sw.ts`, one file at the root, so no `Service-Worker-Allowed` header is needed) |
| `/__cellb/` | the host page (`browser/index.html`, `browser/host.ts`) and its shard worker |
| `/__cellb/app/` | the app: `config.json` (its `wrangler.json`), `worker.js` (`bundleWorkerForBrowser` of `dist/server`), `assets.json` and `assets/` (`dist/client`) |

The ServiceWorker runs `installProjectRouter` with `root`. EmDash builds absolute paths
(`/_emdash/…`), so it gets the whole origin except `/__cellb/` and `/cellb-sw.js`, as it would on
its own Cloudflare route. The host tab runs one shard (`joinProjectShards`) holding the Worker, D1,
KV and R2 in SQLite WASM on OPFS.

### Decisions a reader would otherwise undo

- **The template is unchanged except for its webfonts and the members' sections.** The build
  runs offline, so the Google fonts entry of `astro.config.mjs` and the `<Font>` tags are
  replaced by system font stacks (`src/styles/theme.css`), and EmDash's own Noto Sans for its
  admin is turned off (`fonts: false`). The members' sections add `src/middleware.ts`,
  `src/members/`, `src/pages/members/`, `src/pages/no-access.astro`, a "Members" menu item and
  three collections in `seed/seed.json`.
- **`.assetsignore` is applied after the build** (`scripts/apply-assetsignore.mjs`), the way
  `wrangler deploy` applies it, because CellB refuses the file, as celld does.
- **`EMDASH_SITE_URL`** is EmDash's canonical URL. On Cloudflare EmDash reads it from
  `process.env`. The host page sets it to its own origin in the project's `vars`, and the Node test
  sets it in `process.env`.

### What will surprise you

- **`Error processing $media https://images.unsplash.com/…`** appears during setup without network
  access. The template's seed downloads its sample images, and the posts are created without them.
- **The site's cookies are readable by its pages, and all of them have `Path=/`.** A ServiceWorker
  cannot set real HTTP cookies; see [Running in a
  browser](../../packages/cellb/docs/browser-host.md#what-breaks).
- **Sandboxed plugins are off**, as in the template (`worker_loaders` is commented out).
- **`node:crypto` signature checks throw in the browser.** EmDash's plugin registry verifies
  signed releases with them, so installing plugins from the marketplace does not work there.

## License

MIT
