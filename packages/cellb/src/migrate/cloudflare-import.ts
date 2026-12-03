import {
  createClient,
  MigrationDirtyError,
  MigratorError,
} from "@rivet-dev/durable-object-migrator/client";
import { parse as parseKvValue } from "devalue";
import type { CellSeed, SeedCell } from "../core/cell-seed.js";
import type { DurableObjectId } from "../core/id.js";
import { isOwnedElsewhere } from "../core/runtime.js";

/**
 * Lazy migration from Cloudflare (statewalker/cellb.dev#325), with Rivet's
 * `@rivet-dev/durable-object-migrator`: the Cloudflare Worker is wrapped with its `migratable()`
 * and `migrationRoute()`, and each named Durable Object copies itself from there the first time
 * a cellb node opens it, before its constructor runs. Once copied, the object on Cloudflare
 * refuses app traffic (`migrator.moved`), so a write cannot land in both places.
 *
 * The export is SQL: the object's own tables and rows, its KV entries in `__do_kv` (values in
 * devalue's encoding), its id, name and pending alarm in `__do_meta`. They go into the cell's
 * own KV and alarm, in the cell's format (celld's or workerd's), so the object reads them
 * through its normal storage API.
 *
 * Only objects addressed by name move: cellb derives its own id from the name, so the name is
 * what both runtimes share. An object reached by a unique id (`newUniqueId()`) on Cloudflare has
 * no id cellb accepts yet (statewalker/cellb.dev#326). An object opened by id alone is not
 * looked up on Cloudflare and gets no marker: opened by name later, its import refuses to
 * replace the data it has.
 */
export interface CloudflareImportOptions {
  /** A URL that still reaches the Worker on Cloudflare after the DNS cut-over (its workers.dev URL). */
  workerUrl: string;
  /** The Worker's `WORKER_MIGRATOR_TOKEN`. */
  token: string;
  /** Exports of an object written to meanwhile are tried again this many times (default 10). */
  maxDirtyAttempts?: number;
  /** The delay before the first retry, doubled each time up to 5 s (default 250 ms). */
  retryDelayMs?: number;
}

const KV_TABLE = "__do_kv";
const META_TABLE = "__do_meta";
const KV_BATCH = 200;

/** The `seedCell` of a runtime that imports its named objects from Cloudflare. */
export function cloudflareImport(opts: CloudflareImportOptions): SeedCell {
  if (!opts.workerUrl) throw new Error("cloudflareImport: workerUrl is required");
  if (!opts.token) throw new Error("cloudflareImport: token (WORKER_MIGRATOR_TOKEN) is required");
  const client = createClient({ workerUrl: opts.workerUrl, token: opts.token });
  const maxDirty = opts.maxDirtyAttempts ?? 10;
  const delay = opts.retryDelayMs ?? 250;
  return ({ className, binding, id }) =>
    async (cell) => {
      if (cell.state === "done") return;
      const name = id.name;
      const label = `${className} ${name ?? id.toString()}`;
      // No name to look up on Cloudflare: a cellb-made object, or a name's id passed around as a
      // string (idFromString). Nothing is copied and no marker is written, so a later open by
      // name refuses to replace what the object wrote meanwhile, instead of skipping the import.
      if (name === undefined) return;
      // The only data an import may replace is its own earlier attempt's.
      if (cell.state === "none") {
        if (cell.hasData())
          throw new Error(
            `${label} has data on cellb that did not come from the migration, so cellb will not replace it with the Cloudflare copy. To keep the data on cellb, stop migrating from Cloudflare.`,
          );
        cell.setState("started");
        await cell.commit();
      }
      try {
        const source = (await client.resolve(binding, { name })).id;
        for (let attempt = 1; ; attempt++) {
          try {
            await copyObject(cell, client, binding, source);
            return;
          } catch (e) {
            // A client with stale DNS wrote to the old copy during the export: the copy is void.
            if (!(e instanceof MigrationDirtyError) || attempt >= maxDirty) throw e;
            await sleep(Math.min(delay * 2 ** (attempt - 1), 5_000));
          }
        }
      } catch (e) {
        throw new Error(`Couldn't import ${label} from Cloudflare: ${reason(e)}`, { cause: e });
      }
    };
}

async function copyObject(
  cell: CellSeed,
  client: ReturnType<typeof createClient>,
  binding: string,
  id: string,
): Promise<void> {
  cell.reset();
  // An earlier attempt's export tables.
  cell.exec(`DROP TABLE IF EXISTS "${KV_TABLE}"`);
  cell.exec(`DROP TABLE IF EXISTS "${META_TABLE}"`);
  for await (const page of client.exportObject({ binding, id })) {
    for (const statement of page.statements) {
      // Foreign keys are already off while a seed runs.
      if (/^\s*PRAGMA\s+foreign_keys\b/i.test(statement)) continue;
      // The export never holds the runtime's tables; a statement on one would corrupt the cell.
      if (/\b_cf_/i.test(statement) && !isDataStatement(statement))
        throw new MigratorError(
          "migrator.unsupported",
          `the export touches an internal table: ${statement.slice(0, 80)}`,
        );
      cell.exec(statement);
    }
    await cell.commit();
  }
  for (let offset = 0; ; offset += KV_BATCH) {
    const rows = cell.exec(
      `SELECT key, value FROM "${KV_TABLE}" ORDER BY key LIMIT ${KV_BATCH} OFFSET ${offset}`,
    ).rows;
    for (const [key, value] of rows) cell.kvPut(String(key), parseKvValue(String(value)));
    if (rows.length < KV_BATCH) break;
  }
  const alarm = cell.exec(`SELECT value FROM "${META_TABLE}" WHERE key = 'alarm'`).rows[0]?.[0];
  cell.setAlarm(alarm === undefined || alarm === null ? null : Number(alarm));
  cell.exec(`DROP TABLE "${KV_TABLE}"`);
  cell.exec(`DROP TABLE "${META_TABLE}"`);
  cell.setState("done");
  await cell.commit();
}

/** An INSERT whose `_cf_` is inside a quoted value, not a table name. */
function isDataStatement(statement: string): boolean {
  const head = /^\s*INSERT\s+INTO\s+("(?:[^"]|"")*"|\S+)/i.exec(statement);
  return !!head && !/_cf_/i.test(head[1]);
}

function reason(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof MigratorError && e.code === "migrator.not_a_migrator")
    return `${message} Deploy the Worker wrapped with migratable() and migrationRoute(), and check that the URL reaches it (its workers.dev URL).`;
  return message;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Backfill
// =======================================================================================

const WAKE_ROUTE = /^\/__migrate\/([^/]+)\/wake$/;

/** What `cloudflareWakeRoute` needs of a runtime. */
export interface WakeTarget {
  readonly env: Record<string, unknown>;
  openObject(binding: string, id: DurableObjectId): Promise<void>;
}

/**
 * `POST /__migrate/<BINDING>/wake?name=…`, authenticated with the migrator's token: opens that
 * object on this node, as its first request would, so its import from Cloudflare runs. Answers
 * `{ ok: true }` once the object is open here, or `{ ok: true, elsewhere: true }` when another
 * node owns it (it opened there, so its import ran there). Undefined for every other request.
 */
export function cloudflareWakeRoute(
  req: Request,
  runtime: WakeTarget,
  token: string,
): Promise<Response> | undefined {
  // Every request comes through here: the URL is parsed only for this path.
  if (req.method !== "POST" || !req.url.includes("/__migrate/")) return undefined;
  const url = new URL(req.url);
  const match = WAKE_ROUTE.exec(url.pathname);
  if (!match) return undefined;
  return (async () => {
    if (!(await tokenMatches(req, token)))
      return failure(401, "migrator.unauthorized", "missing or wrong migrator token");
    const binding = decodeURIComponent(match[1]);
    const ns = runtime.env[binding] as { idFromName(name: string): DurableObjectId } | undefined;
    if (!ns || typeof ns.idFromName !== "function")
      return failure(
        404,
        "migrator.unknown_binding",
        `no Durable Object binding named "${binding}"`,
      );
    const name = url.searchParams.get("name");
    if (name === null) return failure(400, "migrator.bad_request", "missing ?name=");
    try {
      await runtime.openObject(binding, ns.idFromName(name));
      return Response.json({ ok: true });
    } catch (e) {
      if (isOwnedElsewhere(e)) return Response.json({ ok: true, elsewhere: true });
      return failure(502, "migrator.import_failed", (e as Error)?.message ?? String(e));
    }
  })();
}

export interface CloudflareBackfillOptions extends CloudflareImportOptions {
  /** A cellb node that serves the project with `cloudflareImport` (`cellb serve --migrate-from`). */
  nodeUrl: string;
  /** The Durable Object binding, as in the wrangler config (for example "ROOMS"). */
  binding: string;
  /** Cloudflare's API, to list the objects (Workers read permission). */
  cloudflare: {
    apiToken: string;
    accountId: string;
    /** The Worker's name. */
    scriptName: string;
    /** The Durable Object class. */
    className: string;
    /** Another API base URL (tests). */
    apiUrl?: string;
  };
  /** The value last passed to `updateStartAt`, or null to start from the beginning. */
  startAt: string | null;
  updateStartAt: (startAt: string) => void | Promise<void>;
  concurrency?: number;
  retries?: number;
  signal?: AbortSignal;
}

/**
 * Copies every object of one class that got no request since the cut-over: lists them with
 * Cloudflare's API, asks the Worker for each one's name, and wakes it by name on the cellb node,
 * whose `cloudflareImport` copies it. Objects already copied are skipped by their import marker.
 * An object with no saved name (reached on Cloudflare only by a unique id) cannot move yet and
 * is reported in `failed` (statewalker/cellb.dev#326).
 */
export async function cloudflareBackfill(opts: CloudflareBackfillOptions) {
  const client = createClient({ workerUrl: opts.workerUrl, token: opts.token });
  const wake = new URL(`/__migrate/${encodeURIComponent(opts.binding)}/wake`, opts.nodeUrl);
  return client.backfill({
    cloudflare: opts.cloudflare,
    startAt: opts.startAt,
    updateStartAt: opts.updateStartAt,
    concurrency: opts.concurrency,
    retries: opts.retries,
    signal: opts.signal,
    migrate: async ({ id }) => {
      const { name } = await client.resolve(opts.binding, { id });
      if (name === null)
        throw new Error(
          `${opts.cloudflare.className} ${id} has no saved name: an object reached by a unique id cannot move to cellb yet (statewalker/cellb.dev#326)`,
        );
      const url = new URL(wake);
      url.searchParams.set("name", name);
      const res = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${opts.token}` },
        signal: opts.signal,
      });
      if (!res.ok)
        throw new Error(`waking ${name} on ${opts.nodeUrl}: ${res.status} ${await res.text()}`);
    },
  });
}

async function tokenMatches(req: Request, token: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [got, want] = await Promise.all(
    [req.headers.get("authorization") ?? "", `Bearer ${token}`].map(
      async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s))),
    ),
  );
  // Compared as digests, whose length does not depend on the input: no early exit on length.
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got[i] ^ want[i];
  return diff === 0;
}

function failure(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}
