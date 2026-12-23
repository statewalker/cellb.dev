/// <reference lib="webworker" />
// The facets a pool of a loaded id held before each facet had its own (statewalker/cellb.dev#646):
// written here as CellB 0.30 kept them, then opened through the isolate's store.

import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { sahpoolOpener, wasmMemoryOpener } from "../../../src/adapters/wasm-sqlite.js";
import { facetPoolsOpener } from "../../../src/isolate/facet-pools.js";
import type { OpenCellSql, SyncSqlDriver } from "../../../src/ports.js";

const scope = self as unknown as DedicatedWorkerGlobalScope;
const ID = { a: "a".repeat(64), b: "b".repeat(64) };
const HOST: Record<string, string> = {
  [`App/${ID.a}`]: "Room/1/facets/a",
  [`App/${ID.b}`]: "Room/1/facets/b",
};
// The facet, one beneath it, and one beneath that.
const cells = (id: string) => [
  `App/${id}`,
  `App/${id}/facets/in%2Fner`,
  `App/${id}/facets/in%2Fner/facets/deep`,
];
const write = (db: SyncSqlDriver, v: string) => {
  db.exec("CREATE TABLE IF NOT EXISTS t(v)", []);
  db.exec("INSERT INTO t VALUES (?)", [v]);
};
const read = (db: SyncSqlDriver) =>
  db.exec("SELECT name FROM sqlite_master WHERE name = 't'", []).rows.length
    ? db.exec("SELECT v FROM t ORDER BY rowid", []).rows.map((r) => r[0])
    : [];
async function using<T>(store: OpenCellSql, cell: string, f: (db: SyncSqlDriver) => T): Promise<T> {
  await store.room?.(cell);
  const db = store(cell);
  try {
    return f(db);
  } finally {
    db.close();
  }
}

scope.addEventListener("message", async (e) => {
  const reply = (v: unknown) => (e.ports[0] as MessagePort).postMessage(v);
  const { format, prefix, hold, after } = e.data as {
    format: "workerd" | "celld";
    prefix: string;
    hold?: boolean;
    after?: boolean;
  };
  try {
    const sqlite3 = (await sqlite3InitModule()) as never;
    const formerName = `${prefix}-code-v1`;
    if (after) {
      const next = facetPoolsOpener({
        prefix,
        hostKey: (k) => HOST[k],
        openPool: (name, o) => sahpoolOpener(sqlite3, { name, ...o }),
        temporary: wasmMemoryOpener(sqlite3),
        former: async () => undefined,
      });
      const opening = using(next, `App/${ID.a}`, read);
      const waited = await Promise.race([
        opening.then(() => false),
        new Promise((r) => setTimeout(r, 500, true)),
      ]);
      reply({ waited });
      e.ports[1].postMessage(await opening);
      return;
    }
    const former = await sahpoolOpener(sqlite3, { name: formerName });
    if (format === "workerd") former.namespace?.("App", "worker-App");
    for (const id of [ID.a, ID.b])
      for (const cell of cells(id)) await using(former, cell, (db) => write(db, `old ${cell}`));
    await former.release();

    const store = () =>
      facetPoolsOpener({
        prefix,
        hostKey: (k) => HOST[k],
        openPool: (name, o) => sahpoolOpener(sqlite3, { name, ...o }),
        temporary: wasmMemoryOpener(sqlite3),
        former: async () => formerName,
      });
    const first = store();
    const all = [...cells(ID.a), ...cells(ID.b)];
    // Both facets at once: they read the same former pool.
    const copied = await Promise.all(
      [ID.a, ID.b].map(async (id) => {
        await first.room?.(`App/${id}`);
        return Promise.all(cells(id).map((c) => using(first, c, read)));
      }),
    );
    for (const cell of all) await using(first, cell, (db) => write(db, "new"));
    for (const id of [ID.a, ID.b]) await first.letGo?.(`App/${id}`);
    // Once copied, a facet is its own pool's: the former one is not read again.
    const second = store();
    const kept: unknown[] = [];
    for (const cell of all) kept.push(await using(second, cell, read));
    for (const id of [ID.a, ID.b]) await second.letGo?.(`App/${id}`);
    // The former pool is as it was.
    const again = await sahpoolOpener(sqlite3, { name: formerName });
    if (format === "workerd") again.namespace?.("App", "worker-App");
    const left: unknown[] = [];
    for (const cell of all) left.push(await using(again, cell, read));
    await again.release();
    // A worker that holds a facet's pool and ends without letting go (an aborted isolate).
    if (hold) {
      const third = store();
      await using(third, `App/${ID.a}`, read);
      reply({ held: true });
      return;
    }
    reply({ copied: copied.flat(), kept, left });
  } catch (err) {
    reply({ error: String((err as Error)?.stack ?? err) });
  }
});
