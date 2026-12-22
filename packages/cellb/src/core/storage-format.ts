/**
 * Which storage format a runtime keeps its objects in (docs/workerd-format.md, "Choosing one"):
 * the one named (an option, or the storage's own), else the one its data is already in, else
 * `CELLB_STORAGE_FORMAT`, else workerd's. celld's format is deprecated: data found in it keeps
 * it, with a warning, until it can be converted to workerd's (statewalker/cellb.dev#326).
 *
 * What each format leaves, and so what tells them apart without writing anything of CellB's own
 * (a workerd-format data directory stays byte for byte `workerd serve`'s):
 *
 * - A data directory or an OPFS pool in workerd's format is laid out as `workerd serve
 *   --data-dir`: a directory per namespace (`<uniqueKey>/<id>.sqlite`, `metadata.sqlite`,
 *   `<id>.facets`), `cache/` from the start, the services' `d1/`, `cron/`, `workflows/`, a
 *   cluster node's `do/` and `__cellb-copies.sqlite`.
 * - In celld's format, and in both formats up to CellB 0.30 (whose default was celld's), every
 *   object's database is a flat file: `<storage>_<id>.sqlite`, and `__…` for CellB's own and
 *   D1's cells (and KV's and the queues', up to 0.30). An object's id tells its format: its
 *   second half authenticates the first under the namespace key (core/id.ts), which differs by
 *   format. The other flat files (D1, KV and queue cells, alarm and migration records: celld's
 *   in both formats up to 0.30) tell nothing more.
 * - `files/`, `r2/`, `kv/` and `queues/` are both formats' (R2, KV and Queues run workerd's
 *   engines in both).
 * - A bucket holds celld's fleet (`cells/`, `nodes/`, `wake/`) or workerd's cluster (`v1/`);
 *   `r2/` is both formats'.
 */
import { namespaceKey, validateId } from "./id.js";

export type StorageFormat = "celld" | "workerd";

/** `CELLB_STORAGE_FORMAT` in the environment (Node): `celld` or `workerd`, else undefined. */
export function environmentStorageFormat(): StorageFormat | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  const named = env?.CELLB_STORAGE_FORMAT;
  return named === "celld" || named === "workerd" ? named : undefined;
}

/**
 * The format of a runtime that names none, on storage that names none and holds no data:
 * workerd's, unless `CELLB_STORAGE_FORMAT=celld` (Node), which lets one test suite run on both.
 */
export function defaultStorageFormat(): StorageFormat {
  return environmentStorageFormat() === "celld" ? "celld" : "workerd";
}

/**
 * What a store's data tells of its format: `celld` or `workerd`; `legacy` for CellB's flat files
 * that tell neither (CellB 0.30 and earlier kept both formats so); `mixed` for objects of both.
 */
export type StoredFormat = StorageFormat | "legacy" | "mixed";

/** A store's data, as `chooseStorageFormat` reads it. */
export interface StoredData {
  /** What its files tell; undefined when it holds none. */
  format: StoredFormat | undefined;
  /** The data, as messages name it: `data directory /srv/data`, `OPFS pool "app"`. */
  name: string;
}

/** Directories only workerd's format keeps in a data directory. */
const WORKERD_DIRECTORIES = new Set(["cache", "d1", "cron", "workflows", "do"]);
/** Directories both formats keep: R2's, and workerd's KV and Queues services'. */
const SHARED_DIRECTORIES = new Set(["files", "r2", "kv", "queues"]);
/** What workerd's layout keeps in a namespace's directory. */
const NAMESPACE_FILE = /^(?:metadata\.sqlite|[0-9a-f]{64}(?:\.\d+)?\.sqlite|[0-9a-f]{64}\.facets)$/;
/** CellB's flat name of an object's database, or of one of its facets': `<storage>_<id>…`. */
const FLAT_OBJECT = /^(.+)_([0-9a-f]{64})(?:_facets_(?:[A-Za-z0-9]|_[0-9A-F]{2})+)*\.sqlite$/;

const validIn = (ns: string, hex: string) => {
  try {
    validateId(ns, hex);
    return true;
  } catch {
    return false;
  }
};

/**
 * What a store's files tell of its format (see above). `paths`: its files and directories,
 * relative to its root, a directory ending in `/` (a directory's files may be given as
 * `<dir>/<name>`; a pool's names are such paths); `scriptName`: the Worker whose objects they
 * are (their namespace keys derive from it). Undefined when they hold no data of either format.
 */
export function storedFormatOf(
  paths: Iterable<string>,
  scriptName: string,
): StoredFormat | undefined {
  let celld = false;
  let workerd = false;
  let legacy = false;
  for (const given of paths) {
    const path = given.replace(/^\/+/, "");
    if (/-(?:wal|shm|journal)$/.test(path)) continue;
    const slash = path.indexOf("/");
    if (slash >= 0) {
      const dir = path.slice(0, slash);
      if (SHARED_DIRECTORIES.has(dir)) continue;
      const name = path.slice(path.lastIndexOf("/") + 1);
      if (WORKERD_DIRECTORIES.has(dir) || NAMESPACE_FILE.test(name)) workerd = true;
      continue;
    }
    if (path === "__cellb-copies.sqlite") {
      workerd = true; // a workerd cluster node's record of its copies
      continue;
    }
    if (!path.endsWith(".sqlite")) continue;
    const m = FLAT_OBJECT.exec(path);
    if (m && !m[1].startsWith("__")) {
      if (validIn(namespaceKey(scriptName, m[1], "celld"), m[2])) {
        celld = true;
        continue;
      }
      if (validIn(namespaceKey(scriptName, m[1], "workerd"), m[2])) {
        workerd = true;
        continue;
      }
    }
    legacy = true;
  }
  if (celld && workerd) return "mixed";
  if (celld) return "celld";
  if (workerd) return "workerd";
  return legacy ? "legacy" : undefined;
}

/** What several stores of one runtime's objects hold together (a project's shards). */
export function combinedFormat(
  formats: readonly (StoredFormat | undefined)[],
): StoredFormat | undefined {
  const found = new Set(formats);
  if (found.has("mixed") || (found.has("celld") && found.has("workerd"))) return "mixed";
  for (const format of ["celld", "workerd", "legacy"] as const)
    if (found.has(format)) return format;
  return undefined;
}

/** Keys only each format's bucket layer writes (celld-cells.ts, workerd-cells.ts). */
const BUCKET_PREFIXES: Record<StorageFormat, readonly string[]> = {
  celld: ["cells/", "nodes/", "wake/"],
  workerd: ["v1/"],
};

/**
 * What a bucket holds: celld's fleet or workerd's cluster, `mixed` for both, undefined when
 * neither (an empty bucket, or R2 objects only). One key of each prefix is asked for.
 */
export async function bucketFormatOf(store: {
  list(prefix: string, opts?: { limit?: number }): Promise<string[]>;
}): Promise<StorageFormat | "mixed" | undefined> {
  const holds = async (prefixes: readonly string[]) => {
    for (const prefix of prefixes) if ((await store.list(prefix, { limit: 1 })).length) return true;
    return false;
  };
  const [celld, workerd] = await Promise.all([
    holds(BUCKET_PREFIXES.celld),
    holds(BUCKET_PREFIXES.workerd),
  ]);
  if (celld && workerd) return "mixed";
  return celld ? "celld" : workerd ? "workerd" : undefined;
}

/** The warning for data found in celld's format, which it keeps. */
export function celldFormatWarning(data: string, how = 'format: "celld"'): string {
  return (
    `cellb: the data in ${data} is in celld's storage format, which is deprecated; CellB keeps ` +
    `it in celld's format. Name it (${how}) to keep it so without this warning: its conversion ` +
    "to workerd's format is to come (statewalker/cellb.dev#326)."
  );
}

/**
 * The format a runtime keeps its objects in: `named` (an option, or its storage's own format);
 * else the one `stored()` finds (CellB's flat files that tell neither: `CELLB_STORAGE_FORMAT`,
 * else celld's, CellB 0.30's default); else `CELLB_STORAGE_FORMAT`; else workerd's. Data kept in
 * celld's format because it is found in it gets one warning through `log`, unless the environment
 * names celld's format. Throws for data in both formats.
 */
export function chooseStorageFormat(
  named: StorageFormat | undefined,
  stored: () => StoredData | undefined,
  log: (message: string) => void = (m) => console.warn(m),
  how?: string,
): StorageFormat {
  if (named) return named;
  const data = stored();
  const env = environmentStorageFormat();
  switch (data?.format) {
    case undefined:
      return env ?? "workerd";
    case "workerd":
      return "workerd";
    case "mixed":
      throw new Error(
        `cellb: the data in ${data.name} has objects in both celld's and workerd's storage formats: name the one to use (${how ?? "format"})`,
      );
    case "legacy":
      if (env) return env;
      break;
    case "celld":
      break;
  }
  if (env !== "celld") log(celldFormatWarning(data.name, how));
  return "celld";
}
