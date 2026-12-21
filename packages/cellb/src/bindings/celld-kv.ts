import type { FilesApi } from "@statewalker/webrun-files";
// @ts-expect-error — vendored JS (scripts/vendor-celld.mjs)
import { kvService } from "../../vendor/celld/kv.js";
// @ts-expect-error — vendored JS (scripts/vendor-workerd-services.mjs)
import { kvService as workerdKvService } from "../../vendor/workerd-services/kv.js";
import { asExecutionContext, DurableObject } from "../core/durable-object.js";
import { type KvFetcher, WorkerdKvNamespace } from "./kv-workerd.js";

/**
 * KV in celld's storage format, as celld stores it and as `workerd serve` answers it:
 *
 * - A namespace is celld's own namespace cell (celld's `services/kv.js`, vendored unchanged,
 *   Apache-2.0): the cell `__KvNamespace:<id>/0` of celld's fleet-wide namespace, its table
 *   `__kv`, values above 1 MiB in a FilesApi (celld: the fleet bucket) through celld's
 *   prepare / put / get / sweep protocol, under `kv-blobs/<cell id>/`. So a namespace moves
 *   between celld and CellB with its cell, as every cell does.
 * - In front of it, workerd serve's KV service itself (`vendor/workerd-services/kv.js`'s Worker:
 *   its requests, checks and answers), and workerd's binding (kv-workerd.ts): the service's
 *   namespace object is replaced by the cell, so what the Worker sees is workerd serve's.
 *
 * The limits are celld_logic::kv's constants (celld 0.6.3).
 */
export const CELLD_KV_LIMITS = {
  maxKeyBytes: 512,
  maxValueBytes: 25 * 1024 * 1024,
  maxInlineValueBytes: 1024 * 1024,
  maxMetadataBytes: 1024,
  minExpirationTtlMs: 60_000,
  maxBulkKeys: 100,
  maxListLimit: 1000,
  sweepBatchRows: 256,
  blobSweepMs: 60_000,
  sweepDisabled: false,
  legacySchema: false,
  failAfterBlobWrite: false,
  raceSweepPut: false,
};

/** A row of celld's `__kvGet`. */
interface CellRow {
  key: string;
  found: boolean;
  value?: ArrayBuffer | Uint8Array;
  tag?: string;
  metadata?: string | null;
  expiration?: number | null;
}

/** celld's namespace cell (`__KvNamespaceCell`), as its binding client calls it. */
interface KvCell {
  __kvGet(request: {
    keys: string[];
    withMetadata: boolean;
    withExpiration?: boolean;
    now: number;
  }): Promise<CellRow[]>;
  __kvPut(request: {
    entries: {
      key: string;
      value: Uint8Array;
      tag: string;
      metadata: string | null;
      expiresAt: number | null;
    }[];
  }): Promise<void>;
  __kvDelete(request: { keys: string[] }): Promise<void>;
  __kvList(request: { prefix: string; limit: number; after: string; now: number }): Promise<{
    keys: { name: string; metadata: string | null; expiration: number | null }[];
    complete: boolean;
  }>;
}

/** The namespace of `__KvNamespace` cells (celld's fleet-wide namespace). */
interface KvCells {
  getByName(name: string): KvCell;
}

interface Engine {
  default: { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> };
}

/** `workerd:bundled` for the service's Worker: one process, the real clock. */
const LOCAL = { processId: "local", clockSkew: 0, advanceClock() {} };

/**
 * The namespace object workerd's service calls (kv.js's `KVNamespace`: `read`, `reserve`,
 * `write`, `remove`, `list`), doing it in celld's cell. A value is stored whole: the cell keeps it
 * inline up to 1 MiB and in the FilesApi above; what the service wrote to `BLOBS` first (a value
 * over its own 64 KiB) is taken from `staged`. Every row reads back inline, so the service reads no
 * blob. `tag` is celld's content tag: text for a string the Worker put, else bytes.
 */
function namespaceObject(cell: () => KvCell, tag: string, staged: Map<string, Uint8Array>) {
  return {
    async read(keys: string[]) {
      const rows = await cell().__kvGet({
        keys,
        withMetadata: true,
        withExpiration: true,
        now: Date.now(),
      });
      return {
        version: 0,
        rows: rows.map((r) =>
          r.found
            ? {
                value: r.value,
                blob: null,
                expiration: r.expiration ?? null,
                metadata: r.metadata ?? null,
              }
            : null,
        ),
      };
    },
    reserve() {},
    async write(
      key: string,
      value: Uint8Array | null,
      blob: string | null,
      expiration: number | null,
      metadata: string | null,
    ) {
      const url = `http://blobs/${blob}`;
      const bytes = value ?? staged.get(url);
      staged.delete(url);
      if (!bytes) throw new Error("The value was collected before its write.");
      await cell().__kvPut({
        entries: [{ key, value: bytes, tag, metadata, expiresAt: expiration }],
      });
      return 0;
    },
    async remove(key: string) {
      await cell().__kvDelete({ keys: [key] });
      return 0;
    },
    async list(prefix: string, after: string, limit: number) {
      const page = await cell().__kvList({ prefix, limit, after, now: Date.now() });
      return page.keys.map((k) => ({
        key: k.name,
        expiration: k.expiration,
        metadata: k.metadata,
      }));
    },
    async collectAll() {},
  };
}

/** The KV of a project with `kv_namespaces`, in celld's storage format. */
export function celldKv(files: FilesApi, root = "/kv-blobs") {
  const service = celldKvService(files, root);
  const front = (workerdKvService({ DurableObject }, LOCAL) as Engine).default;
  // SHARD: the namespace of `__KvNamespace` cells, once the host has it.
  const env: { SHARD?: unknown } = {};
  const fetcher = (namespace: string): KvFetcher => {
    // celld_logic::kv::cell_name: one cell, shard 0.
    const cell = () => (env.SHARD as KvCells).getByName(`${namespace}/0`);
    return {
      fetch(request) {
        const tag = request.headers.get("content-type")?.startsWith("text/plain")
          ? "text"
          : "bytes";
        const staged = new Map<string, Uint8Array>();
        const object = namespaceObject(cell, tag, staged);
        const serviceEnv = {
          SHARD: { idFromName: (name: string) => ({ toString: () => name }), get: () => object },
          BLOBS: {
            async fetch(url: string, init?: RequestInit) {
              if (init?.method !== "PUT") return new Response(null, { status: 404 });
              staged.set(url, new Uint8Array(await new Response(init.body).arrayBuffer()));
              return new Response(null, { status: 204 });
            },
          },
        };
        return front.fetch(
          request,
          serviceEnv,
          asExecutionContext({ props: { namespace }, waitUntil() {}, passThroughOnException() {} }),
        );
      },
    };
  };
  return {
    KvNamespaceCell: service.KvNamespaceCell,
    env,
    /** A `kv_namespaces` binding: the namespace its `id` names, else its binding name. */
    binding: (namespace: string) => new WorkerdKvNamespace(() => fetcher(namespace)),
  };
}

const b64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function readAll(files: FilesApi, path: string): Promise<Uint8Array | undefined> {
  if (!(await files.exists(path))) return undefined;
  const chunks: Uint8Array[] = [];
  for await (const c of files.read(path)) chunks.push(c);
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

/** celld's KV service on this host: its limits, and its blobs in `files` under `root`. */
function celldKvService(files: FilesApi, root: string) {
  const dirOf = (cell: { ctx: { id: { toString(): string } } }) =>
    `${root}/${cell.ctx.id.toString()}`;
  return kvService({
    DurableObject,
    limits: () => CELLD_KV_LIMITS,
    blob: async (cell: any, request: any, value?: Uint8Array) => {
      const dir = dirOf(cell);
      switch (request.mode) {
        case "prepare":
          return { reference: `${request.digest}-${crypto.randomUUID().replace(/-/g, "")}` };
        case "put":
          await files.write(`${dir}/${request.reference}`, [value as Uint8Array]);
          return { ok: true };
        case "get": {
          const bytes = await readAll(files, `${dir}/${request.reference}`);
          return bytes ? { found: true, value: bytes } : { found: false };
        }
        case "sweep": {
          const live = new Set<string>(request.live ?? []);
          if (await files.exists(dir))
            for await (const f of files.list(dir)) {
              const name = f.path.split("/").pop() ?? "";
              if (f.kind === "file" && !live.has(name)) await files.remove(f.path);
            }
          return { ok: true };
        }
        default:
          throw new Error(`unknown KV blob mode ${request.mode}`);
      }
    },
    btoa: (bytes: Uint8Array) => b64(bytes),
    atob: (text: string) => unb64(text),
  }) as { KvNamespaceCell: unknown };
}
