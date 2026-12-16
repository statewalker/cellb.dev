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

```
pnpm install                # at the repository root
pnpm start                  # Node: http://127.0.0.1:8008 (PORT, HOST, DATA=./data)
pnpm build:browser          # the browser installation's bundle (dist/cellb) and ServiceWorker
pnpm exec vite --config browser/vite.config.ts
                            # then open /__cellb/ (the host tab) and /__cellb/client.html
```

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
