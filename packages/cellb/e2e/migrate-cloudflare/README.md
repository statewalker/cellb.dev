# Migration from Cloudflare (P11r)

The fixture of `e2e/p11r-migrate-cloudflare.test.ts` (statewalker/cellb.dev#325):

- `counter.js`: the application, a counter with SQL rows, KV entries and an alarm.
- `wrangler.json` and `cloudflare.js`: the Cloudflare side. The application wrapped with
  `@rivet-dev/durable-object-migrator`'s `migratable()` and `migrationRoute()`, run by the real
  workerd (the pinned devDependency), which stands in for Cloudflare.
- `cellb/`: the same application, unwrapped, served by a cellb node with `migrateFrom`.
