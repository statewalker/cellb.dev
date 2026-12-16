/// <reference lib="webworker" />
// The Matrix project's shard: the Worker, its Durable Objects, Workflows, D1, KV and R2, in
// SQLite WASM on OPFS.
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { serveProjectShard } from "@statewalker/cellb/browser";

serveProjectShard({
  sqlite3: () =>
    (sqlite3InitModule as never as (o: object) => Promise<never>)({
      print() {},
      printErr() {},
    }),
});
