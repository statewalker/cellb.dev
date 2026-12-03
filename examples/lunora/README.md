# A Lunora app on CellB

`@statewalker/lunora-example`: [Lunora](https://github.com/anolilab/lunora)'s `examples/todo-app`,
built for Lunora's `celld` target and run on CellB, in Node and in Chromium, plus Lunora's own
celld conformance run (the worker `test:celld` boots in a live celld) pointed at CellB. The package
is private: it is a test of CellB, not a library, and Lunora is alpha.

Lunora's `@lunora/platform-celld` targets [denoland/celld](https://github.com/denoland/celld), the
celld CellB follows, so a Lunora app built for celld is a third-party workload for CellB: a
generated `ShardDO` with SQLite, hibernatable WebSockets with tags, alarms, and Lunora's
reactive engine on top. Research: statewalker/statewalker-root#281
(`subjects/platform/research/lunora.md`); this example: statewalker/statewalker-root#532.

## How to use it

```
pnpm install          # in examples/ (their own workspace; CellB from npm); needs network
pnpm test             # in this directory: lunora codegen, then the todo-app on CellB in Node
pnpm test:browser     # codegen, cellb build, then the same in Chromium (Playwright)
pnpm test:tck         # Lunora's celld conformance run, on CellB in Node (about a minute)
```

`lunora codegen` reads `lunora.config.ts` (`target: "celld"`) and writes `lunora/_generated/`
(not committed). CellB's `loadProject` bundles `src/server/index.ts` with esbuild, as it does any
wrangler project.

## Versions

Pinned exactly in `package.json`, and transitively by the examples' lockfile: `lunorash`
`1.0.0-alpha.483` (with `@lunora/cli` `1.0.0-alpha.523`, `@lunora/runtime` and `@lunora/client`
`1.0.0-alpha.308`), `@lunora/platform-celld` `1.0.0-alpha.44`, and the conformance packages
listed there. The copied Lunora sources are from commit `3742718` (2026-12-02); `NOTICE` lists
them. CellB: `~0.16.0` from npm.

## What it shows

`test/lunora-on-cellb.test.ts` (Node, `loadProject` on the source folder) and
`test/browser/lunora-in-browser.spec.ts` (Chromium: `cellb build` output loaded in a Dedicated
Worker, SQLite WASM on OPFS) make the same calls (`test/scenario.ts`):

1. The app loads with nothing in `unsupported`.
2. `todos:add` and `todos:list` answer over `POST /_lunora/rpc`.
3. A second Lunora client (`LunoraClient` from `lunorash/client`, its WebSocket carried by the
   runtime) subscribed to `todos:list` on `/_lunora/ws` receives the new list after the first
   client adds a todo, and is `connected` (no polling fallback).
4. The data survives a runtime restart (Node: the same `data` directory; Chromium: a new worker
   on the same OPFS storage).

Two changes to Lunora's todo-app, both from Lunora's celld target, not from CellB: codegen for
celld omits the admin revocation store (`platform_unsupported_feature`: celld has no named admin
tokens), so the entry and `wrangler.jsonc` drop `AdminRevocationDO`.

## Lunora's conformance run on CellB

`tck/` is Lunora's `packages/platform-celld/__tests__/celld` worker and its test, with the test's
`fetch` and `WebSocket` answered by CellB instead of a `celld dev` node. It runs the
`@lunora/platform` host contract and the `@lunora/shard-engine` contract inside real cells, then
D1, KV, R2, Queues, Workflows, cron, Worker Loader, sqlite-vec, the shard registry, hibernatable
sockets over a real transport, and SSE live streams through Lunora's adapters.

Result on CellB 0.16.0 (`unsupported: []`): **71 passed, 9 skipped, 1 known gap** of 80.

- **The known gap**, pinned in `KNOWN_GAPS` (the leg must still fail, so a fix shows):
  `host contract > ShardHost > serializes mutations so no two closures interleave`. Two sibling
  `blockConcurrencyWhile()` sections run at once on CellB; workerd and celld run them one after
  the other. statewalker/cellb.dev#346.
- **The 9 skips** are the suites' own, for test hooks the celld TCK worker does not supply, the
  same on celld: dispatch-level isolation (`never lets a task outside a mutation observe its
  uncommitted writes`), recycle simulation (2 socket legs), mutable socket tags, the dead-letter
  hooks (3 scheduler legs), runtime cron registration, and a terminal dispose.
- **Not run here:** Lunora's celld services, containers and two-node fleet projects
  (`celld-services`, `celld-containers`, `celld-fleet`). They deploy into celld's local state or
  a bucket with celld's own CLI, which has no CellB equivalent in this harness.
