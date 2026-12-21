/// <reference lib="webworker" />
// A browser node on a bucket in this origin's OPFS (`bucket: { opfs, node }`) that CellB 0.29
// wrote: the job's objects are put in the bucket first, then the project runs on it and its
// paths are fetched until `until` is in every answer's text (bucket-029.spec.ts).
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { BrowserFilesApi } from "@statewalker/webrun-files-browser";
import { browserProjectRuntime } from "../../../src/browser.js";
import { filesApiObjectStore } from "../../../src/bucket/object-store.js";
import type { WranglerConfig } from "../../../src/index.js";

const scope = self as unknown as DedicatedWorkerGlobalScope;
scope.onmessage = async (e) => {
  const reply = (v: unknown) => (e.ports[0] as MessagePort).postMessage(v);
  const job = e.data as {
    config: WranglerConfig;
    code: string;
    /** The bucket's OPFS directory, and the objects to put in it first: key, base64, attrs. */
    bucket: string;
    objects?: [string, string, Record<string, unknown>?][];
    node: string;
    path: string;
    /** Fetch `path` again, every 100 ms, until the answer holds this text (`tries` times at most). */
    until?: string;
    tries?: number;
  };
  const log: string[] = [];
  try {
    const root = await navigator.storage.getDirectory();
    const store = filesApiObjectStore(
      new BrowserFilesApi({
        rootHandle: await root.getDirectoryHandle(job.bucket, { create: true }),
      }),
      "",
    );
    for (const [key, b64, attrs] of job.objects ?? [])
      await store.put(
        key,
        Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)),
        undefined,
        attrs,
      );
    const sqlite3 = await (sqlite3InitModule as (o: unknown) => Promise<unknown>)({
      print() {},
      printErr() {},
    });
    const run = `${job.node}-${Date.now().toString(36)}`;
    const host = await browserProjectRuntime({
      config: job.config,
      code: { bundle: job.code },
      sqlite3,
      pool: `cells-${run}`,
      filesDir: `files-${run}`,
      bucket: { opfs: job.bucket, node: job.node, leaseTtlMs: 3_000 },
      log: (m) => log.push(m),
    });
    let text = "";
    try {
      for (let i = 0; i < (job.tries ?? 200); i++) {
        text = await (await host.runtime.fetch(new Request(`http://browser${job.path}`))).text();
        if (!job.until || text.includes(job.until)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
    } finally {
      await host.close();
    }
    reply({ ok: true, text, log });
  } catch (err) {
    reply({ ok: false, error: String((err as Error)?.stack ?? err), log });
  }
};
