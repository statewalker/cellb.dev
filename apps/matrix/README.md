# A Matrix homeserver on CellB

`@statewalker/cellb-matrix`: [matrix-workers](https://github.com/nkuntz1934/matrix-workers), a
Matrix homeserver written for Cloudflare Workers (Hono, D1, KV, R2, eight Durable Objects,
Workflows), run on CellB in two hosts, and used by a browser Matrix client in both:

- **Node:** CellB's `loadProject` behind a `node:http` server (`node/server.ts`).
- **A browser tab:** the host page runs the Worker in a Dedicated Worker (SQLite WASM on OPFS),
  and a ServiceWorker routes the origin's `/_matrix/…` requests to it (`browser/`, the topology
  of [Running cells in a browser](../../packages/cellb/docs/browser-host.md),
  `joinProjectShards`).

The Worker's code (`src/`) and schema (`migrations/`) are matrix-workers' own, unchanged
(MIT, `NOTICE`, `LICENSE.matrix-workers`). What CellB needs is in `cellb/` and `wrangler.jsonc`:

- `cellb/entry.ts` is `main`: matrix-workers' Worker, plus its D1 schema applied to a fresh
  database before the first request (on Cloudflare, its `DEPLOYMENT.md` applies the files by
  hand with `wrangler d1 execute`). The files are recorded in `d1_migrations`.
- `wrangler.jsonc` keeps every binding, without the Cloudflare account, ids, custom domain, the
  VPC LiveKit service and the Email Service. `SERVER_NAME` is `localhost`.

## How to use it

One command starts the homeserver on CellB and serves the browser client, already pointed at it
(`scripts/launch.ts`). It needs only this repository: no Cloudflare account.

```
pnpm install                     # once, at the repository root
cd apps/matrix
pnpm matrix node                 # CellB in Node
pnpm matrix browser              # CellB in a browser tab
```

- **`pnpm matrix node`** starts the homeserver on CellB in Node at `http://127.0.0.1:8008`. Its
  state is kept in `./data`. The script prints the client's URL
  (`http://localhost:5173/__cellb/client.html?hs=…`); open it, register, and use it. Any other
  Matrix client works against the homeserver URL too.
- **`pnpm matrix browser`** builds the browser installation if `dist/` lacks it, then serves the
  pages and prints two URLs:
  - Open the **host tab** (`http://localhost:5173/__cellb/`) first and keep it open: it runs the
    homeserver, with its state in the browser's OPFS.
  - Then open the **client** (`…/__cellb/client.html`) in another tab. If the host tab is not
    running, the client says so.

Options:

- `--open` opens the URLs in the system's browser.
- `--port N` is the pages' port (default 5173).
- `--hs-port N` is the Node homeserver's port (default 8008).
- `--data DIR` is where the Node homeserver keeps its state (default `./data`).
- `--rebuild` builds the browser installation again.

Ctrl-C stops everything. From the repository root, the same command is
`pnpm --filter @statewalker/cellb-matrix matrix node`.

The parts on their own: `pnpm start` runs the Node homeserver alone (`PORT`, `HOST`,
`DATA=./data`), and `pnpm build:browser` builds the browser installation (`dist/cellb` and the
ServiceWorker).

`browser/client.html` is a small Matrix client on [matrix-js-sdk](https://github.com/matrix-org/matrix-js-sdk):
register or log in, create a room with an invite, accept invites, read and send messages. Its
homeserver is this origin (the browser installation) or `?hs=<url>` (any other, such as the Node
one). Element or any other client works against the Node installation too: its homeserver URL
is the server's.

## What is checked

`pnpm test` (Vitest, `test/node.test.ts`): the Node installation over HTTP: versions and login
flows, two users in a room with an invite and messages over `/sync` and `/messages`, media
upload and download (R2), a profile, device and one-time keys (E2EE), and users, rooms and
messages kept across a restart on the same data folder.

`pnpm build:browser && pnpm test:browser` (Playwright, `test/browser/matrix-client.spec.ts`): the
browser client, driven through its UI, once against each installation:

1. Alice and Bob register, each in their own tab.
2. Alice creates a room and invites Bob; Bob's client receives the invite over `/sync`.
3. Bob joins; Alice sends a message and Bob's tab shows it; Bob replies and Alice's tab shows it.
4. Alice logs in again with her password in a new tab and reads the room's history.

Both pass in Chromium (CellB in the tab: about 8 s; CellB in Node: about 5 s).

`test/browser/launch.spec.ts` runs `pnpm matrix node` and `pnpm matrix browser` as a person would.
Each time it reads the URLs the script prints, registers a user in the client page, creates a
room, sends a message, and then stops the script with Ctrl-C (SIGINT). In browser mode it also
checks that the client says to open the host tab when no homeserver answers yet.

## What it does not cover

- **Federation** with other homeservers (`/_matrix/federation`, `RoomJoinWorkflow`): a
  `localhost` server name is not reachable by others. CellB runs Workflows, but nothing here
  starts one.
- **Calls** (Cloudflare Calls, TURN, LiveKit), **push** (APNs, Sygnal), **email** (3PID):
  they need Cloudflare's or Apple's services and their secrets.
- **Sliding sync, OIDC and the admin dashboard** load (nothing is `unsupported`), but no test
  uses them.

matrix-workers' own behaviour, the same on Cloudflare: an invited user's `/sync` is not woken by
the invite (`notifyUsersOfEvent` wakes joined members only), so the invite arrives when that long
poll ends, within 25 s. A user with no events yet gets `/sync` answers without waiting.
