# Storage formats: celld's or workerd's

CellB keeps a Durable Object's state in one of two formats. The format decides three things at
once, so an object written by one runtime reads the same in the other:

| | `celld` (default) | `workerd` |
|---|---|---|
| Ids (`idFromName`) | namespace key `cells:v1:<len>:<script>:<Class>` | workerd's `uniqueKey`, `<script>-<Class>` |
| Tables in the object's database | `_cf_KV(scope, k, v)`, `_cf_ALARM`, `_cf_METADATA(scope, actor_name)`, `_cf_WAKE`, `_cf_FACETS` | `_cf_KV(key, value) WITHOUT ROWID`, `_cf_METADATA(key, value)` with the alarm at key 1 in nanoseconds |
| Bucket layout | `celldBucket`: `cells/<Class>:<id>/own.json`, LTX files | `workerdBucket`: `v1/do/<ns>/<id>/own.json`, snapshots and per-commit batches of SQLite pages, gzipped Cap'n Proto |

Both derive ids the same way (HMAC-SHA-256 keyed by the SHA-256 of the namespace key); only the
key differs. KV values are V8-serialized in both.

## Choosing one

A runtime's format is, in order: its `format` option, its storage's own (`celldBucket` is celld,
`workerdBucket` is workerd), the environment variable `CELLB_STORAGE_FORMAT=workerd` (Node), else
celld.

```ts
// Node: objects on an S3 bucket that workerd instances share.
import { s3ObjectStore, workerdBucket } from "@statewalker/cellb";
import { loadProject } from "@statewalker/cellb/node";
const bucket = workerdBucket(s3ObjectStore({ endpoint, bucket: "b", prefix: "app", ...keys }), {
  scriptName: "my-worker", // the wrangler `name`: workerd's uniqueKey is <name>-<Class>
});
const project = await loadProject("./my-worker", { bucket });

// Browser (loadProject from "@statewalker/cellb/browser"): the same layout in OPFS, IndexedDB or S3.
const inTab = await loadProject("/apps/my-worker/", {
  bucket: { opfs: "fleet", node: "tab-1", format: "workerd" },
});

// No bucket: workerd's ids and tables in the local SQLite files only.
const local = await loadProject("./my-worker", { format: "workerd" });
```

## Sharing a bucket with workerd

`workerd serve --experimental wrangler.json --cluster-addr …` with `WORKERD_CLUSTER_BUCKET` set to
the same bucket and prefix forms a cluster whose objects CellB continues, and the other way round:

- **A clean stop** of either releases its objects (`own.json` names no node); the next to open one
  claims the next epoch and restores the last session: its newest snapshot and the batches after it.
- **A crash**: the other takes the object over once the dead node's lease has run out (workerd's
  is about 20 s; `workerdBucket`'s `leaseTtlMs`, 20 s by default).
- **While a live node owns an object, the other refuses it.** workerd forwards a request for an
  object another workerd instance owns over its peer protocol (an HTTP `CONNECT`, then a Cap'n Proto
  RPC session); CellB speaks neither side of it, so between the two runtimes an object moves only by
  release or lease expiry.

`e2e/p11o-workerd-rustfs.test.ts` runs the real workerd (the pinned `workerd` devDependency) and
CellB on one RustFS bucket through all three cases.

## What differs from workerd

- **Behaviour, not storage.** In the workerd format CellB still answers as celld where celld and
  workerd disagree (error wording, KV, D1, Queues, Workflows, static assets, R2).
  `test/p73-workerd-serve-conformance.test.ts` runs every scenario that `workerd serve` can run
  against its recording (`conformance/record-workerd-serve.ts`): 43 agree, and the rest are pinned
  there with their reasons.
- **Facets** are lanes of their root object, named by CellB's facet key (the SHA-256 of the facet's
  name), not by workerd's URI-encoded name: workerd restores them, but as facets of other names.
- **Alarms of objects nobody holds.** workerd keeps an alarm index in the bucket (`v1/alarms/…`);
  `workerdBucket` neither writes nor reads it, so an alarm fires when its object is next opened on
  a CellB node, or on a workerd node that has the index entry.
- **Retry counts of a failing alarm** are kept in memory, as workerd keeps them.
- The `ltx` browser storage (the LTX VFS) is celld's LTX only.
