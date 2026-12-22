# workerd is CellB's behavioural reference

- **Date:** 2026-12-04
- **Status:** accepted (the maintainer's decision, given 2026-12-03 and 2026-12-04 on
  statewalker/cellb.dev#331 and statewalker/cellb.dev#274)
- **Replaces:** "celld is the judge" in [conformance.md](../conformance.md)

## Context

CellB has been judged by celld: each scenario is recorded on the real celld 0.6.3, and CellB must
give the same answers ([conformance.md](../conformance.md)). The reason was that CellB shares
celld's storage and fleet, so a cell should behave the same whichever runtime serves it next.

Since then:

- celld has had no commit or release since v0.6.3 (2026-10-21), as statewalker/cellb.dev#331
  records.
- CellB stores objects in workerd's format too, joins `workerd serve` clusters and speaks their
  protocol ([workerd-format.md](../workerd-format.md)).
- P73 replays the real `workerd serve` (the pinned `workerd` devDependency) against CellB. On
  2026-12-04, CellB gives the same answers in 37 of the 71 scenarios workerd serve runs. Of the 34
  that differ (`conformance/workerd-serve-differs.ts`), 27 differ because CellB follows celld where
  celld and workerd disagree: error wording, KV, D1, Queues, Workflows, static assets, R2,
  WebSockets.

## Decision

workerd is the main reference for CellB's behaviour, and CellB is aligned with it.

- **Every area follows workerd**, whatever the storage format. The `celld` format, celld's bucket
  layout, ownership records and peer protocol stay supported. They decide where and how a cell is
  stored and reached, not how the Workers and Durable Object APIs behave.
- **Where celld and workerd disagree, CellB answers as `workerd serve` does.** Each scenario
  pinned in `workerd-serve-differs.ts` because "CellB follows celld" is a difference to remove.
- **The judge moves to workerd.**
  - A scenario CellB aligns is judged by `workerd serve`'s recording
    (`conformance/golden-workerd-serve/`), with its celld transcript kept on file.
  - Today P09's `judge: "workerd"` reads only `conformance/golden-workerd/`, which Miniflare's
    recorder writes, and only for Durable Objects, `vars` and Worker Loader projects. A first
    change under statewalker/cellb.dev#274 lets the judge read `workerd serve`'s recordings, so that a KV,
    D1, R2, Queues, Workflows or static-assets scenario can switch.
  - A scenario `workerd serve` cannot run stays judged by celld until it can. Today these are the
    projects with `worker_loaders` (facets, Dynamic Workers), service bindings (`services`: the
    `wd-jsrpc-*`, `wd-rpc-stub-gc-warning` and `wd-js-rpc-streams-cancel-reason-*` tests) or
    `sqlite_vec`.
  - This ADR is the reason that `conformance.md` asks for before a scenario changes judge.

## Consequences

- **Cells that move between celld and CellB may answer differently** in the areas where the two
  runtimes disagree. This is accepted.
- **Each area is its own change** (statewalker/cellb.dev#274), with its own tests, and moves its
  scenarios off `workerd-serve-differs.ts`.
  - An area whose engine keeps data is D1, KV, R2, Queues or Workflows. Changing that engine (for
    example, from Miniflare's D1 simulator to workerd's D1) carries a migration and rollback note
    for data written by the old engine, in its ticket and changeset.
- **celld 0.6.3 stays pinned for the interop tests** (storage, ownership, peers), which check that
  data and calls cross between the runtimes.
- **The site compares against workerd first** (`site/src/pages/index.astro`), and its numbers come
  from the recorded goldens.

## Update, 2026-12-21

The maintainer's rule since: CellB does not keep compatibility with celld, which is deprecated;
the target is full compatibility with workerd. Every scenario is now judged by workerd
(statewalker/cellb.dev#274): by `workerd serve`'s recording where it runs the project, else by the
same workerd binary through Miniflare (`conformance/golden-workerd/`, which now also records the
projects with service bindings to the Worker's own entrypoints). celld's recording judges only a
scenario workerd cannot run at all, with the reason in `celldOnly`: today `vectordb`, whose SQL
uses sqlite-vec ([conformance.md](../conformance.md)).
