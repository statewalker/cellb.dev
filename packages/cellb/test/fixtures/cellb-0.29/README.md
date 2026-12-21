# What CellB 0.29.0 wrote

The data the storage-format tests (`test/p08l-storage-format-choice.test.ts`) start from: what
`@statewalker/cellb@0.29.0` left after one `GET /write` of `project/` (a Durable Object counting
in the KV API with an alarm set, one counting in SQL, one made by `newUniqueId()`, a D1 table, a
KV pair and an R2 object). Each file holds `written` (what `/write` answered: the unique id
among it) and the files or bucket objects, each gzipped and in base64.

| File | What 0.29.0 wrote |
| --- | --- |
| `data-celld.json` | `loadProject(project, { data })`: a data directory in its default format, celld's |
| `data-workerd.json` | `loadProject(project, { data, format: "workerd" })` |
| `bucket-celld.json` | `loadProject(project, { bucket: celldBucket(store, { node: "n1" }) })`: a celld fleet |
| `bucket-workerd.json` | `loadProject(project, { bucket: workerdBucket(store, { node: "n1", scriptName: "fmt" }) })` |
| `bucket-kv-queue-celld.json` | the same for `kv-queue/`, in a celld fleet's bucket |
| `bucket-kv-queue-workerd.json` | the same for `kv-queue/`, in a workerd cluster's bucket |

`kv-queue/` holds KV entries with metadata, an expiration, a value over workerd's inline limit
(64 KiB) and one over celld's (1 MiB: a blob in the node's files, which a fleet node kept in
memory, so the bucket holds only its row), and six messages in a queue without a consumer.

To write them again, copy this directory into one where `npm install @statewalker/cellb@0.29.0
esbuild@0.25` ran, and, with `CELLB_STORAGE_FORMAT` unset:

```sh
node make-data.mjs "$(mktemp -d)" default data-celld.json
node make-data.mjs "$(mktemp -d)" workerd data-workerd.json
node make-bucket.mjs celld bucket-celld.json
node make-bucket.mjs workerd bucket-workerd.json
node make-bucket.mjs celld bucket-kv-queue-celld.json kv-queue
node make-bucket.mjs workerd bucket-kv-queue-workerd.json kv-queue
```

The project's `/read` route came after (0.29.0 never ran it): it reads every binding, and
answers a binding's error in its place.
