/**
 * The objects of an LTX store's FilesApi beside its cells, as a bucket every runtime over the
 * store reads: workerd's `bucket` services keep theirs there (KV's values over 64 KiB below
 * `services/kv/`), as on the threads' shared files of Node shards (adapters/files-ltx.ts). The
 * store's thread serves them over a port of their own (`serveLtxObjects`), apart from the VFS's
 * shared buffer, whose reads block the runtime's thread; the runtime asks through
 * `ltxObjectsClient` (statewalker/cellb.dev#541).
 */
import type { FilesApi } from "@statewalker/webrun-files";
import {
  filesApiObjectStore,
  type ObjectAttributes,
  type ObjectStore,
  ObjectStoreRefusal,
  PreconditionFailedError,
  type PutConditions,
} from "../bucket/object-store.js";

/** What a runtime sends `serveLtxObjects` to have its own port served. */
export interface LtxObjectsOpen {
  op: "objects";
  port: MessagePort;
}

/** Whether a message to an LTX store opens the objects' port (`LtxObjectsOpen`). */
export const isLtxObjectsOpen = (m: unknown): m is LtxObjectsOpen =>
  typeof m === "object" && m !== null && (m as { op?: unknown }).op === "objects";

interface Ask {
  id: number;
  op: "get" | "put" | "list" | "delete";
  key?: string;
  body?: Uint8Array;
  cond?: PutConditions;
  attrs?: ObjectAttributes;
  prefix?: string;
  opts?: { limit?: number };
}

interface Failure {
  name: string;
  message: string;
  status?: number;
  code?: string;
}

/** Serves the objects of `files` (below `root`, as `filesApiObjectStore` keeps them) on `port`. */
export function serveLtxObjects(files: FilesApi, port: MessagePort, root = ""): void {
  const store = filesApiObjectStore(files, root);
  port.onmessage = async (e: MessageEvent<Ask>) => {
    const m = e.data;
    try {
      let value: unknown;
      if (m.op === "get") value = await store.get(m.key as string);
      else if (m.op === "put")
        value = await store.put(m.key as string, m.body as Uint8Array, m.cond, m.attrs);
      else if (m.op === "list") value = await store.list(m.prefix as string, m.opts);
      else if (m.op === "delete") value = await store.delete(m.key as string);
      else throw new Error(`ltx objects: unknown op ${String(m.op)}`);
      port.postMessage({ id: m.id, value });
    } catch (err) {
      const e = err as Partial<ObjectStoreRefusal>;
      const error: Failure = {
        name: e?.name ?? "Error",
        message: String(e?.message ?? err),
        ...(err instanceof ObjectStoreRefusal && { status: err.status, code: err.code }),
      };
      port.postMessage({ id: m.id, key: m.key, error });
    }
  };
}

/** The objects `serveLtxObjects` serves on the other end of `port`, as an `ObjectStore`. */
export function ltxObjectsClient(port: MessagePort): ObjectStore & { close(): void } {
  let next = 0;
  let closed = false;
  const waiting = new Map<number, { resolve(v: unknown): void; reject(e: unknown): void }>();
  port.onmessage = (
    e: MessageEvent<{ id: number; key?: string; value?: unknown; error?: Failure }>,
  ) => {
    const { id, key, value, error } = e.data;
    const w = waiting.get(id);
    if (!w) return;
    waiting.delete(id);
    if (!error) return w.resolve(value);
    if (error.name === "PreconditionFailedError")
      return w.reject(new PreconditionFailedError(key ?? ""));
    if (error.name === "ObjectStoreRefusal")
      return w.reject(new ObjectStoreRefusal(error.status ?? 500, error.code ?? "", error.message));
    w.reject(new Error(error.message));
  };
  const ask = <T>(m: Omit<Ask, "id">) =>
    new Promise<T>((resolve, reject) => {
      if (closed) return reject(new Error("ltx objects: the store is closed"));
      const id = ++next;
      waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
      port.postMessage({ id, ...m });
    });
  return {
    get: (key) => ask({ op: "get", key }),
    put: (key, body, cond, attrs) => ask({ op: "put", key, body, cond, attrs }),
    list: (prefix, opts) => ask({ op: "list", prefix, opts }),
    delete: (key) => ask({ op: "delete", key }),
    /** Ends the port: what was asked and not answered fails. */
    close() {
      closed = true;
      port.close();
      for (const w of waiting.values()) w.reject(new Error("ltx objects: the store is closed"));
      waiting.clear();
    },
  };
}
