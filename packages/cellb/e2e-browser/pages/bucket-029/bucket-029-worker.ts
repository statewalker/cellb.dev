/// <reference lib="webworker" />
// A browser node on a bucket in this origin's OPFS (`bucket: { opfs, node }`) that CellB 0.29
// wrote: the job's objects are put in the bucket first, then the project runs on it and its
// paths are fetched until `until` is in every answer's text (bucket-029.spec.ts). With `ltx`, the
// cells are in an OPFS directory of LTX files (`bucket: { ltx }`), the job's files put there first.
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
    /** Instead of a bucket: the cells' LTX directory, and the files to put in it first. */
    ltx?: string;
    ltxFiles?: [string, string][];
    /** The project's files directory (a new one per run when not given), and files to put in it. */
    filesDir?: string;
    projectFiles?: [string, string][];
    node: string;
    path: string;
    /** Fetch `path` again, every 100 ms, until the answer holds this text (`tries` times at most). */
    until?: string;
    tries?: number;
  };
  const log: string[] = [];
  try {
    const root = await navigator.storage.getDirectory();
    const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const filesDir = job.filesDir ?? `files-${job.node}-${Date.now().toString(36)}`;
    const into = async (name: string, files: [string, string][] = []) => {
      const dir = new BrowserFilesApi({
        rootHandle: await root.getDirectoryHandle(name, { create: true }),
      });
      for (const [path, b64] of files) await dir.write(path, [bytes(b64)]);
    };
    await into(filesDir, job.projectFiles);
    if (job.ltx) await into(job.ltx, job.ltxFiles);
    else {
      const store = filesApiObjectStore(
        new BrowserFilesApi({
          rootHandle: await root.getDirectoryHandle(job.bucket, { create: true }),
        }),
        "",
      );
      for (const [key, b64, attrs] of job.objects ?? [])
        await store.put(key, bytes(b64), undefined, attrs);
    }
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
      filesDir,
      bucket: job.ltx ? { ltx: job.ltx } : { opfs: job.bucket, node: job.node, leaseTtlMs: 3_000 },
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
