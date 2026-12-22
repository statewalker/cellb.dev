import type { FilesApi } from "@statewalker/webrun-files";
import { ltxLog } from "../bucket/ltx-log.js";
import { filesApiObjectStore } from "../bucket/object-store.js";
import { scopeOf } from "../core/celld-schema.js";

/**
 * The LTX log on a webrun-files FilesApi (OPFS in browsers, a directory on Node), without
 * ownership: the same writer as celldBucket (src/bucket/ltx-log.ts), on the FilesApi as an
 * object store. Keys are celld's: `<dir>/<Class>:<id>/ltx/e<epoch>/0000/<min>-<max>.ltx`
 * (`dir` defaults to "/cells"), so the files read the same in celld.
 */
export interface FilesApiLtxLogOptions {
  /** Where the `cells/` keys live; defaults to "/cells". */
  dir?: string;
  /** The epoch the files are written in (no ownership); 0 by default. */
  epoch?: number;
  intervalMs?: number;
  onError?: (cellKey: string, error: unknown) => void;
}

/** The LTX log on a FilesApi, as described in the module comment above. */
export function filesApiLtxLog(files: FilesApi, opts: FilesApiLtxLogOptions = {}) {
  const dir = (opts.dir ?? "/cells").replace(/\/$/, "");
  const root = dir.endsWith("/cells") ? dir.slice(0, -"/cells".length) : dir;
  const store = filesApiObjectStore(files, root);
  const log = Object.assign(ltxLog(store, { defaultEpoch: opts.epoch ?? 0, compact: true }), {
    intervalMs: opts.intervalMs,
    onError: opts.onError,
  });
  // celld's LTX layout: a runtime on it keeps celld's ids and tables (docs/workerd-format.md).
  return {
    format: "celld" as const,
    durability: log,
    backup: log,
    /**
     * workerd's services' objects (KV's values over 64 KiB) beside the cells, below
     * `services/<path>/`: every runtime on the files reads them.
     */
    services: { store, prefix: "services/" },
    /** Whether the files hold the cell (any LTX file of it), from a listing of its directory. */
    async holds(cellKey: string) {
      const cell = `${root}/cells/${scopeOf(cellKey)}`;
      if (!(await files.exists(cell))) return false;
      for await (const f of files.list(cell, { recursive: true }))
        if (f.kind === "file") return true;
      return false;
    },
  };
}
