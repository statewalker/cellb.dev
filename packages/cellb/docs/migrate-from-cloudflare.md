# Migrating from Cloudflare

A Workers project with SQLite-backed Durable Objects moves from Cloudflare to CellB nodes while
it serves, with its data, and its code does not change ([cellb.dev#325](https://github.com/statewalker/cellb.dev/issues/325)). CellB uses
Rivet's [`@rivet-dev/durable-object-migrator`](https://github.com/rivet-dev/durable-object-migrator)
(MIT), the same package Orange's `orange migrate` is built on.

## How it works

1. **Wrap the Worker on Cloudflare.** Add the migrator's two lines to the Worker and deploy it
   with a `WORKER_MIGRATOR_TOKEN` secret (the package's README, "Step 1"):

   ```ts
   import { migratable, migrationRoute } from "@rivet-dev/durable-object-migrator/worker";
   export const Room = migratable(RoomImpl);
   export default {
     fetch(req, env, ctx) {
       const migrator = migrationRoute(req, env, { token: env.WORKER_MIGRATOR_TOKEN });
       if (migrator) return migrator;
       return app.fetch(req, env, ctx);
     },
   };
   ```

   Nothing changes for users. The Worker now answers `/__migrate/*` requests that carry the token.

2. **Run the unwrapped project on CellB with `--migrate-from`.** Give it a URL that still reaches
   the Worker on Cloudflare after the DNS cut-over, such as its `workers.dev` URL:

   ```sh
   WORKER_MIGRATOR_TOKEN=… WORKERD_CLUSTER_KEY=… AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… \
     npx cellb serve ./app --bucket s3://cells/app --migrate-from https://app.acme.workers.dev
   ```

   A new bucket keeps the objects in workerd's format, as a workerd cluster does, which needs the
   cluster's key (`--cluster-key`, `WORKERD_CLUSTER_KEY`); on the bucket of a celld fleet the node
   keeps celld's (deprecated) format instead ([Storage formats](workerd-format.md#choosing-one)).

   With the library, give `startFleetNode` the option
   `migrateFrom: { workerUrl, token }`, or give any runtime
   `seedCell: cloudflareImport({ workerUrl, token })`.

3. **Point DNS at the CellB nodes.** Each named object copies itself the first time a CellB node
   opens it, before its constructor runs. From then on the copy on Cloudflare refuses app traffic
   (`migrator.moved`), so a write cannot land in both places.

4. **Backfill.** Copy the objects that got no request. This lists them with Cloudflare's API and
   wakes each one by name on a CellB node:

   ```sh
   CELLB_MIGRATE_WORKER_URL=https://app.acme.workers.dev WORKER_MIGRATOR_TOKEN=… \
   CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… \
   npx cellb migrate backfill --node http://cellb-1:8080 --binding ROOMS --class Room \
     --script app --state backfill.pos
   ```

   Cloudflare's list API shows new objects only after a few minutes, so run it a few minutes
   after the cut-over. Run it again without `--state` to confirm nothing was missed. Objects that
   were already copied are skipped.

## What a copy holds

The migrator exports an object as SQL. CellB runs it on the cell's database with foreign keys
off. The export holds:

- the object's own tables, rows, indexes, triggers and views;
- the `AUTOINCREMENT` counters;
- the KV entries, which go into the cell's KV and keep their types (a `Date` stays a `Date`);
- the pending alarm, which goes into the cell's alarm and fires on CellB.

All of it lands in the cell's own format, celld's or workerd's (`--format`). It is logged and
durable before the object's first event runs.

The import marker is `_cf_IMPORT` in the cell's database, one of CellB's own tables, like
`_cf_LOG`. Once it says `done`, the cell is never imported again, even after
`storage.deleteAll()` or on another node. This matters because the export of an object that has
already moved still answers with the data it had at the move.

## When a copy fails

A copy that fails does not let the object start on partial data: the events waiting for it fail
with the cause, and the next event tries again from the start. Retries cover these cases:

- **An export the object wrote to meanwhile.** A client with stale DNS still reached Cloudflare.
  The migrator calls the export dirty, and CellB starts it again, up to 10 times with backoff.
- **A copy that stopped halfway.** CellB removes what that attempt wrote first.

A cell that holds data that did not come from the migration is not overwritten. That is a cell
served on CellB before `--migrate-from` was set. Its requests fail with "has data on CellB that
did not come from the migration", and the copy on Cloudflare keeps serving.

## Limits

- **Only objects addressed by name move.** CellB derives its own id from a name, so the name is
  what both runtimes share. An object reached on Cloudflare only by a unique id
  (`newUniqueId()`) has no id CellB accepts yet ([cellb.dev#326](https://github.com/statewalker/cellb.dev/issues/326)). The backfill reports such objects as
  failed. An object opened by id alone on CellB is not looked up on Cloudflare, and gets no
  import marker. That covers a name's id passed around as a string and read back with
  `idFromString`. Opened by name later, after its instance has closed, it refuses to replace
  what it wrote meanwhile; while that instance is still open, a request by name reaches it
  unimported ([cellb.dev#359](https://github.com/statewalker/cellb.dev/issues/359)). Open migrating objects by name until they have moved.
- **These do not move:** KV namespaces, R2, D1, Queues, Workflows and secrets. Neither do
  KV-backed (non-SQLite) Durable Objects or virtual tables (FTS5), which the migrator does not
  export.
- **Writes after the cut-over stay on CellB.** A rollback (DNS back to Cloudflare, with
  `MIGRATOR_DISABLED=true` on the Worker) does not bring them back.
- **The wake route is on every node that migrates:** `POST /__migrate/<BINDING>/wake?name=`. Only
  a request with the migrator's token passes. Every other `/__migrate/` request reaches the
  Worker as usual.
