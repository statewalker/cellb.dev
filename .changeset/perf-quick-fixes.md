---
"@statewalker/cellb": minor
---

Faster Durable Objects on Node and in browsers (statewalker/cellb.dev#290):

- **Node, cells kept in local files:** WAL with one sync per commit, as workerd syncs, instead of SQLite's default rollback journal (about four fsyncs a commit on the event loop). Writes now grow with concurrent clients.
  - `nodeSqliteOpener(dir, { durability: "normal" })` syncs at checkpoints only: a process crash loses nothing, a power loss may lose the last commits.
  - `cellb serve`'s fleet nodes (celld's and workerd's formats) use `"normal"`: their bucket replaces a cell's file whenever they take the cell.
- **Node driver:** prepared statements are reused (bounded, per connection, dropped on a schema change or a rollback).
- **Ids:** `idFromName` remembers recent names, instead of two HMACs per call.
- **Browser:** pool databases use `locking_mode=EXCLUSIVE`. SQLite keeps its page cache across transactions instead of re-reading the file over OPFS each time, which raises reads about 16×.
- **Warning:** CellB warns once when AsyncLocalStorage runs on Node 22's `async_hooks`, which makes Durable Object calls about 3× costlier. Run Node with `--experimental-async-context-frame` (`cellb serve` adds it), or set `CELLB_ASYNC_HOOKS_OK=1`.
