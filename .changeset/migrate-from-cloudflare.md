---
"@statewalker/cellb": minor
---

Migrate a Workers project's Durable Objects from Cloudflare while it serves, with Rivet's `@rivet-dev/durable-object-migrator`.

- **Lazy copy.** Run `cellb serve --migrate-from <workers.dev URL>` (with `WORKER_MIGRATOR_TOKEN`), or pass `migrateFrom` to `startFleetNode`. Each named object then copies itself, before its first construction, from the Worker wrapped with the migrator: its SQL tables, KV values and pending alarm.
- **Backfill.** `cellb migrate backfill` and `cloudflareBackfill()` copy the objects nobody requested.
- **New runtime option.** `seedCell` (with `cloudflareImport()`) fills a cell before its object's first construction.
- **New runtime method.** `runtime.openObject(binding, id)` opens one object on a node.

See `docs/migrate-from-cloudflare.md`.
