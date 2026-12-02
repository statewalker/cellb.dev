import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { sqliteObjectStore } from "../src/node.js";

// statewalker/cellb.dev#295: celld dev writes to the same objects.sqlite3. Opening the store while
// celld holds a write lock must wait for it (busy_timeout), not fail at its first statement.

/** Another connection, on its own thread, holding a write lock on `file` for `ms`. */
function holdWriteLock(file: string, ms: number): Promise<Worker> {
  const worker = new Worker(
    `
    const { workerData, parentPort } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(workerData.file);
    db.exec("CREATE TABLE IF NOT EXISTS held (x)");
    db.exec("BEGIN IMMEDIATE");
    db.exec("INSERT INTO held VALUES (1)");
    parentPort.postMessage("locked");
    setTimeout(() => { db.exec("COMMIT"); db.close(); parentPort.postMessage("released"); }, workerData.ms);
    `,
    { eval: true, workerData: { file, ms } },
  );
  return new Promise((resolve, reject) => {
    worker.once("message", () => resolve(worker));
    worker.once("error", reject);
  });
}

describe("P81 sqliteObjectStore next to a writer", () => {
  it("opens a bucket file another connection is writing: it waits for the lock", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "p81-")), "objects.sqlite3");
    const worker = await holdWriteLock(file, 300);
    const store = sqliteObjectStore(file); // blocks until the worker commits, then goes on
    await store.put("k", new TextEncoder().encode("v"));
    expect(new TextDecoder().decode((await store.get("k"))?.body)).toBe("v");
    store.close();
    await worker.terminate();
  });
});
