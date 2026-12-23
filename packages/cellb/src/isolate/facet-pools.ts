/**
 * The facets of loaded code in a browser (statewalker/cellb.dev#646): each facet an object of the
 * host starts has an OPFS pool of its own, with the facets beneath it, named by its key in the
 * host. So the facet keeps its data whatever loaded Worker runs it, under whatever class name, as
 * on workerd and on Node (statewalker/cellb.dev#438). A pool belongs to one worker at a time:
 * the isolate a facet leaves gives its pool back (`letGo`) before the next one opens it.
 *
 * Before, a pool held every facet of one loaded id. A facet with no pool yet takes what the pool
 * of the id now loaded holds of it (`former`), which is left as it is.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import type { sahpoolOpener } from "../adapters/wasm-sqlite.js";
import { DataDirLayout, type LayoutFiles } from "../core/workerd-layout.js";
import { legacyCellKey } from "../core/workerd-state.js";
import type { OpenCellSql } from "../ports.js";
import { facetPoolName } from "./pool-name.js";

type Pool = Awaited<ReturnType<typeof sahpoolOpener>>;
type PoolOptions = { initialCapacity?: number; retryable?: boolean };

/** In its pool a facet is object `<digest>` of this namespace, in workerd's layout. */
const FACET = "facet";
/** A new pool's slots: a database, its journal, and room for one facet beneath it. */
const SLOTS = 6;

export interface FacetPoolsOptions {
  /** What the pools' names begin with. */
  prefix: string;
  /** An isolate-local cell key's key in the host; undefined for the isolate's own databases. */
  hostKey(cellKey: string): string | undefined;
  openPool(name: string, opts: PoolOptions): Promise<Pool>;
  /** Where the isolate's own databases go (its runtime's alarm index): they are not kept. */
  temporary: OpenCellSql;
  /** The pool that held every facet of this loaded id, if there is one. */
  former(): Promise<string | undefined>;
  /** How long (ms) to wait for a pool another worker still holds (default 10 s). */
  waitMs?: number;
}

/** A data directory's files in memory: where a facet tree index is made. */
function memoryFiles(): LayoutFiles {
  const files = new Map<string, Uint8Array>();
  return {
    exists: (path) => files.has(path),
    read: (path) => files.get(path),
    write(path, at, bytes) {
      const held = files.get(path) ?? new Uint8Array(0);
      const next = new Uint8Array(Math.max(held.length, at + bytes.length));
      next.set(held);
      next.set(bytes, at);
      files.set(path, next);
    },
    truncate: (path, size) => void files.set(path, (files.get(path) as Uint8Array).slice(0, size)),
    remove: (path) => void files.delete(path),
    mkdir() {},
    topFiles: () => [],
    moveDatabase() {},
  };
}

/** The part of a cell key that names the facet an object of the host started. */
const topOf = (cellKey: string) => cellKey.split("/facets/", 1)[0];

export function facetPoolsOpener(opts: FacetPoolsOptions): OpenCellSql {
  type Entry = { key: string; ready: Promise<Pool>; pool?: Pool };
  /** The pools open here, by the facet's isolate-local key. */
  const pools = new Map<string, Entry>();

  /** Opens a pool; one that a worker just ended still holds is waited for. */
  const openPool = async (name: string): Promise<Pool> => {
    const until = Date.now() + (opts.waitMs ?? 10_000);
    for (let delay = 20; ; delay = Math.min(delay * 2, 500)) {
      try {
        return await opts.openPool(name, { initialCapacity: SLOTS, retryable: true });
      } catch (e) {
        const held = (e as { name?: string })?.name === "NoModificationAllowedError";
        if (!held || Date.now() >= until) throw e;
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  };

  /** Copies what the loaded id's former pool holds of facet `top` into its own pool. */
  const copyFormer = async (pool: Pool, top: string, digest: string) => {
    const name = await opts.former();
    if (!name) return;
    const from = await openPool(name);
    try {
      const [storage, id] = top.split("/");
      const root = `${FACET}/${digest}.sqlite`;
      // workerd's layout: `<uniqueKey>/<id>.sqlite`, `<id>.<n>.sqlite` and `<id>.facets`.
      const suffix = (path: string) => {
        const file = path.split("/").at(-1) ?? "";
        return path.includes("/") && file.startsWith(`${id}.`) ? file.slice(id.length) : undefined;
      };
      // CellB's flat names: `<Class>_<id>.sqlite`, `<Class>_<id>_facets_<segment>….sqlite`.
      const keyOf = (path: string) => {
        const key = legacyCellKey(path, storage);
        return key && topOf(key) === top ? key : undefined;
      };
      // A worker killed in a write left a half-written database and the journal that undoes it.
      // The copy takes no journal, so SQLite rolls it back first, as at any open.
      const databases: string[] = [];
      from.exportFiles?.((path) => {
        if (path.endsWith(".sqlite") && (suffix(path) ?? keyOf(path)) !== undefined)
          databases.push(path);
        return false;
      });
      for (const path of databases) {
        const db = from.openPath(path);
        try {
          db.exec("SELECT count(*) FROM sqlite_master", []);
        } finally {
          db.close();
        }
      }
      let files = (from.exportFiles?.((path) => suffix(path) !== undefined) ?? []).map(
        ([path, bytes]): [string, Uint8Array] => [`${FACET}/${digest}${suffix(path)}`, bytes],
      );
      if (!files.some(([path]) => path === root)) {
        const keyed = (from.exportFiles?.((path) => keyOf(path) !== undefined) ?? [])
          .map(([path, bytes]) => ({ key: keyOf(path) as string, bytes }))
          .sort((a, b) => a.key.length - b.key.length);
        // The facets beneath it are numbered as workerd numbers them, in an index of its own.
        const index = memoryFiles();
        const layout = new DataDirLayout(index);
        layout.place(FACET, FACET);
        files = keyed.map(({ key, bytes }) => [
          layout.databasePath(`${FACET}/${digest}${key.slice(top.length)}`) as string,
          bytes,
        ]);
        const facets = `${FACET}/${digest}.facets`;
        const numbers = index.read(facets);
        if (numbers) files.push([facets, numbers]);
        if (!files.some(([path]) => path === root)) return;
      }
      // The facet's own database last: once it is there, the copy is whole.
      files.sort((a, b) => Number(a[0] === root) - Number(b[0] === root));
      await pool.importFiles?.(files, { overwrite: true });
    } finally {
      await from.release();
    }
  };

  let copying: Promise<unknown> = Promise.resolve();
  /** One copy at a time: they share the former pool. */
  const adoptFormer = (pool: Pool, top: string, digest: string): Promise<void> => {
    const copy = copying.then(() => copyFormer(pool, top, digest));
    copying = copy.catch(() => {});
    return copy;
  };

  const start = async (top: string, key: string, digest: string): Promise<Pool> => {
    const pool = await openPool(facetPoolName(opts.prefix, digest));
    try {
      pool.namespace?.(FACET, FACET, { adopt: true });
      if (!pool.has?.(key)) await adoptFormer(pool, top, digest);
    } catch (e) {
      await pool.release();
      throw e;
    }
    return pool;
  };
  const open = (top: string, hostKey: string): Entry => {
    const digest = bytesToHex(sha256(utf8ToBytes(hostKey)));
    const key = `${FACET}/${digest}`;
    const entry: Entry = { key, ready: start(top, key, digest) };
    entry.ready = entry.ready.then((pool) => {
      entry.pool = pool;
      return pool;
    });
    pools.set(top, entry);
    // A pool that did not open is tried again at the facet's next start.
    entry.ready.catch(() => {
      if (pools.get(top) === entry) pools.delete(top);
    });
    return entry;
  };
  const inPool = (entry: Entry, top: string, cellKey: string) =>
    `${entry.key}${cellKey.slice(top.length)}`;

  return Object.assign(
    ((cellKey) => {
      const top = topOf(cellKey);
      if (opts.hostKey(top) === undefined) return opts.temporary(cellKey);
      const entry = pools.get(top);
      if (!entry?.pool) throw new Error(`the storage of facet ${cellKey} is not open`);
      return entry.pool(inPool(entry, top, cellKey));
    }) as OpenCellSql,
    {
      room(cellKey: string): Promise<void> | undefined {
        const top = topOf(cellKey);
        const hostKey = opts.hostKey(top);
        if (hostKey === undefined) return undefined;
        const entry = pools.get(top) ?? open(top, hostKey);
        if (entry.pool) return entry.pool.room?.(inPool(entry, top, cellKey));
        return entry.ready.then((pool) => pool.room?.(inPool(entry, top, cellKey)));
      },
      async letGo(cellKey: string): Promise<void> {
        const entry = pools.get(cellKey);
        if (!entry) return;
        const pool = await entry.ready.catch(() => undefined);
        if (pools.get(cellKey) === entry) pools.delete(cellKey);
        await pool?.release();
      },
    },
  );
}
