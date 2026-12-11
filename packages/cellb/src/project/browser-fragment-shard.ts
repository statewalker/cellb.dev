/**
 * A shard worker of the fragment host in a browser (#191; statewalker-root ADR
 * 2026-11-21-fragment-host-and-routing): one worker of the pool the origin's tabs share
 * (`joinFragmentShards`), running every enabled fragment's project side by side, each in a
 * namespace of its own (its OPFS pool and files directory, keyed by the fragment's id).
 *
 *   ServiceWorker:  installProjectRouter(self, { basePath: "/" })   // <base>fragments/<id>/…
 *   each page:      joinFragmentShards({ shards, spawn, serviceWorker, basePath: "/" })
 *   shard worker:   serveFragmentShard({ sqlite3 })
 *
 * A page's request `<prefix><id>/<path>` reaches fragment `id`'s fragment DO, the object at
 * `idFromName(<id>)` of its entry binding, at `/<path>`; the stub's call runs in the shard that
 * owns the object, through the router as any call between shards. A call between shards,
 * `http://cellb.internal/fragments/<id>/…`, reaches that fragment's cells. Fragments share the
 * worker's realm: they are trusted, and each project's bundle reads its own `cloudflare:workers`
 * scope.
 */
import { serveHttpInWorker, type WorkerHttpService } from "@statewalker/webrun-http-browser/sw";
import { sahpoolOpener, wasmMemoryOpener } from "../adapters/wasm-sqlite.js";
import type { DurableObjectNamespace } from "../core/namespace.js";
import type { CellRuntimeOptions } from "../core/runtime.js";
import { shardOf } from "../core/shard.js";
import { isIsolatePoolOf } from "../isolate/pool-name.js";
import type { SyncSqlDriver } from "../ports.js";
import { cellsHttpHandler, servePageRequest } from "../transport/cells-http.js";
import { CfWebSocket } from "../ws/server.js";
import { carryWebSocketHeaders } from "../ws/upgrade.js";
import { handedOverError, handOverOf, shardOfCellFile } from "./browser-fragment-handovers.js";
import { clearRemoval, pendingRemovals, removalEpoch } from "./browser-fragment-removals.js";
import { browserProjectRuntime } from "./browser-host.js";
import { throughRouter, upgradeOverPort } from "./browser-shards.js";
import {
  FRAGMENT_ADD,
  FRAGMENT_EXPORT,
  FRAGMENT_IMPORT,
  FRAGMENT_REMOVE,
  FRAGMENT_SHARD_INIT,
  FRAGMENTS_KEY,
  type FragmentPoolsExport,
  type FragmentPoolsImport,
  type FragmentShardAdd,
  type FragmentShardInit,
  type FragmentShardRemove,
  INTERNAL_ORIGIN,
} from "./browser-tab-protocol.js";
import { hostOf, linkTo, remoteBase, runtimePath } from "./fragment-routes.js";
import type { ServicePlacement, ServiceResolver } from "./service-bindings.js";

const CLOSE = "cellb:shard-close";
/** The Durable Object binding taken as a fragment DO when the fragment names none. */
const FRAGMENT_BINDING = "FRAGMENT";

/** The runtime's alarm index (core/alarms.ts): its cell key, and its file in a pool. */
const ALARMS_DB = "__cellb/alarms";
const ALARMS_FILE = "__cellb_alarms.sqlite";
const ALARM_COLUMNS = "cell_key, class_name, id_hex, at";

/** An alarm index's rows; closes the driver. */
function alarmRows(index: SyncSqlDriver): unknown[][] {
  try {
    const exists = index.exec("SELECT 1 FROM sqlite_master WHERE name = 'alarms'", []).rows.length;
    return exists ? index.exec(`SELECT ${ALARM_COLUMNS} FROM alarms`, []).rows : [];
  } finally {
    index.close();
  }
}

/** Adds rows to an alarm index, made as core/alarms.ts makes it. */
function writeAlarmRows(index: SyncSqlDriver, rows: unknown[][]): void {
  index.exec(
    "CREATE TABLE IF NOT EXISTS alarms (cell_key TEXT PRIMARY KEY, class_name TEXT, id_hex TEXT, at INTEGER)",
    [],
  );
  for (const row of rows)
    index.exec(`INSERT OR REPLACE INTO alarms (${ALARM_COLUMNS}) VALUES (?, ?, ?, ?)`, row);
}

interface Loaded {
  host: Awaited<ReturnType<typeof browserProjectRuntime>>;
  handler: (req: Request) => Promise<Response>;
  entry: string;
  /** Its Durable Object bindings, as its configuration declares them. */
  bindings: string[];
  /** Where its cells are: the shard that owns one, or undefined for this one. */
  route: NonNullable<CellRuntimeOptions["route"]>;
}

const unavailable = (reason: string): ServicePlacement => ({ kind: "unavailable", reason });

const text = (status: number, message: string) =>
  new Response(message, { status, headers: { "content-type": "text/plain" } });

/** `<id>/<rest>` after a prefix → the fragment id and the path `/<rest>`; undefined if malformed. */
function split(rest: string): { id: string; path: string } | undefined {
  const slash = rest.indexOf("/");
  try {
    const id = decodeURIComponent(slash < 0 ? rest : rest.slice(0, slash));
    return id ? { id, path: slash < 0 ? "/" : rest.slice(slash) } : undefined;
  } catch {
    return undefined;
  }
}

/** The fragment's entry: `entry`, or its FRAGMENT binding, or its only Durable Object binding. */
function entryOf(add: FragmentShardAdd): string {
  const names = (add.config.durable_objects?.bindings ?? []).map((b) => b.name);
  const chosen =
    add.entry ??
    (names.includes(FRAGMENT_BINDING)
      ? FRAGMENT_BINDING
      : names.length === 1
        ? names[0]
        : undefined);
  if (!chosen || !names.includes(chosen))
    throw new Error(
      add.entry
        ? `"${add.id}": no Durable Object binding "${add.entry}"`
        : `"${add.id}": no fragment DO: name its binding ${FRAGMENT_BINDING}, or give its entry`,
    );
  return chosen;
}

/** The worker side of the fragment host's shard pool: call it in the shard worker's script. */
export function serveFragmentShard(opts: {
  /** An initialized SQLite WASM module, or a function that makes one. */
  sqlite3: unknown | (() => Promise<unknown>);
  /** `browserProjectRuntime`'s `isolateScript`. */
  isolateScript?: URL;
}): void {
  const scope = globalThis as unknown as {
    addEventListener(type: "message", fn: (e: MessageEvent) => void): void;
  };
  const internalHost = new URL(INTERNAL_ORIGIN).host;
  const fragments = new Map<string, Loaded>();
  // Fragments that left this shard on a disable (statewalker/cellb.dev#362): a page's request for
  // one answers 503, as the router's would, until it is added again.
  const disabled = new Set<string>();
  let init: FragmentShardInit | undefined;
  let service: WorkerHttpService | undefined;
  let ready!: (s: WorkerHttpService) => void;
  const serviceReady = new Promise<WorkerHttpService>((r) => (ready = r));
  let sqlite: Promise<unknown> | undefined;
  const sqlite3 = () =>
    (sqlite ??=
      typeof opts.sqlite3 === "function"
        ? (opts.sqlite3 as () => Promise<unknown>)()
        : Promise.resolve(opts.sqlite3));

  /** One request from the router: a page's, to a fragment DO, or a call between shards. */
  async function serve(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.host === internalHost) {
      const at = url.pathname.slice(`/${FRAGMENTS_KEY}/`.length);
      const target = url.pathname.startsWith(`/${FRAGMENTS_KEY}/`) ? split(at) : undefined;
      const loaded = target && fragments.get(target.id);
      if (!loaded) return text(503, `cellb: no fragment "${target?.id ?? ""}" in this shard`);
      return upgradeOverPort(await loaded.handler(req));
    }
    if (init?.runtimesPrefix && url.pathname.startsWith(init.runtimesPrefix))
      return serveRuntime(req, url, init.runtimesPrefix);
    const prefix = init?.prefix ?? `/${FRAGMENTS_KEY}/`;
    const target = url.pathname.startsWith(prefix)
      ? split(url.pathname.slice(prefix.length))
      : undefined;
    const loaded = target && fragments.get(target.id);
    if (target && !loaded && disabled.has(target.id))
      return text(503, `cellb: fragment "${target.id}" is disabled`);
    if (!target || !loaded) return text(404, `no fragment "${target?.id ?? ""}" on this host`);
    const forwarded = new URL(target.path, url);
    forwarded.search = url.search;
    const ns = loaded.host.runtime.env[loaded.entry] as DurableObjectNamespace;
    const stub = ns.get(ns.idFromName(target.id));
    // As a project's Worker gets a page's request: its cookies in, its Set-Cookie out, no control
    // headers; its Cookie and a socket's upgrade carried onto the rebuilt request (a browser
    // drops them from every Request it builds).
    return upgradeOverPort(
      await servePageRequest(req, (inner) =>
        stub.fetch(carryWebSocketHeaders(inner.headers, new Request(forwarded, inner))),
      ),
    );
  }

  /**
   * A page's request to `<runtimesPrefix><user>/<name>/<path>` (statewalker/cellb.dev#443): to
   * `idFromName("<user>/<name>")` of the app-runtime class, at `/<path>`. Only that binding, and
   * only if its fragment declares it as a Durable Object binding: no other class is reached here.
   */
  async function serveRuntime(req: Request, url: URL, prefix: string): Promise<Response> {
    const route = init?.appRuntime;
    const target = runtimePath(url.pathname, prefix);
    if (!route || !target) return text(404, "cellb: no app runtime at this path");
    const loaded = fragments.get(route.fragment);
    if (!loaded)
      return disabled.has(route.fragment)
        ? text(503, "cellb: the app runtimes' fragment is disabled")
        : text(404, "cellb: the app runtimes' fragment is not on this host");
    if (!loaded.bindings.includes(route.binding))
      return text(404, `cellb: no Durable Object binding "${route.binding}" for app runtimes`);
    const forwarded = new URL(target.path, url);
    forwarded.search = url.search;
    const ns = loaded.host.runtime.env[route.binding] as DurableObjectNamespace;
    const stub = ns.get(ns.idFromName(target.name));
    return upgradeOverPort(
      await servePageRequest(req, (inner) =>
        stub.fetch(carryWebSocketHeaders(inner.headers, new Request(forwarded, inner))),
      ),
    );
  }

  /**
   * Where the service bindings of fragment `caller` find `service` (#192), at each call: the
   * target's fragment DO decides. On this shard, JS RPC in the runtime; on another, a request
   * through the router (a MessagePort); on another host by the route table, HTTP.
   */
  const servicesOf =
    (caller: string): ServiceResolver =>
    (service) => {
      if (closing || !fragments.has(caller))
        return unavailable(`the calling fragment "${caller}" is not active`);
      const host = hostOf(init?.routes, service);
      if (host !== "local") {
        const base = remoteBase(host, service, init?.peers);
        return base
          ? { kind: "link", send: linkTo(base, (r) => fetch(r)) }
          : unavailable(`fragment "${service}" is at ${host}, and this host has no way there`);
      }
      const target = fragments.get(service);
      if (!target) return unavailable(`no fragment "${service}" is active in this shard`);
      const ns = target.host.runtime.env[target.entry] as DurableObjectNamespace;
      const id = ns.idFromName(service);
      const className = target.host.runtime.durableObjectBindings[target.entry];
      const send = target.route(`${className}/${id}`, id);
      return send ? { kind: "link", send } : { kind: "runtime", runtime: target.host.runtime };
    };

  async function add(msg: FragmentShardAdd): Promise<string[]> {
    if (!init) throw new Error("the shard is not started");
    if (closing) throw new Error("the shard is closing");
    if (fragments.has(msg.id)) return fragments.get(msg.id)?.host.unsupported ?? [];
    // Handed over (statewalker/cellb.dev#261): another host writes its objects now.
    const handedOver = await handOverOf(msg.id);
    if (handedOver) throw handedOverError(msg.id, handedOver);
    const entry = entryOf(msg);
    const route = throughRouter(
      init,
      serviceReady,
      `${INTERNAL_ORIGIN}/${FRAGMENTS_KEY}/${encodeURIComponent(msg.id)}/`,
    );
    const host = await browserProjectRuntime({
      config: msg.config,
      code: msg.code,
      assetFiles: msg.assetFiles,
      ai: msg.ai,
      browser: msg.browser,
      sqlite3: await sqlite3(),
      // Its own namespace: a pool and a files directory of its own, in every shard.
      pool: `${FRAGMENTS_KEY}-${msg.id}-shard-${init.shard}`,
      filesDir: `${FRAGMENTS_KEY}-${msg.id}-files-${init.shard}`,
      isolateScript: opts.isolateScript,
      ownDatabasesScope: init.shards > 1 ? `s${init.shard}` : undefined,
      route,
      services: servicesOf(msg.id),
    });
    // Closed while it loaded: it never serves here.
    if (closing) {
      await host.close().catch(() => {});
      throw new Error("the shard is closing");
    }
    // Again, now that this shard holds the fragment's pool: a hand-over that marked it while the
    // code loaded has either found the pool held (its export failed) or exported it, and then the
    // marker is there (statewalker/cellb.dev#261). Either way no second writer runs.
    const handedOverSince = await handOverOf(msg.id);
    if (handedOverSince) {
      await host.close().catch(() => {});
      throw handedOverError(msg.id, handedOverSince);
    }
    fragments.set(msg.id, {
      host,
      entry,
      bindings: (msg.config.durable_objects?.bindings ?? []).map((b) => b.name),
      route,
      handler: cellsHttpHandler(host.runtime, { passUpgrades: true }),
    });
    return host.unsupported;
  }

  async function remove(id: string): Promise<void> {
    const loaded = fragments.get(id);
    if (!loaded) return;
    // Unrouted first, so no new request reaches it while it closes.
    fragments.delete(id);
    await loaded.host.close();
  }

  /**
   * A fragment's data in this shard deleted (statewalker-root#261), once it is closed: its SQLite
   * pool (SQLite WASM's `removeVfs`, which also lets the same pool be made again) and its files
   * directory, and its isolated Workers' pools (statewalker/cellb.dev#251): `.<pool>-ISO-<id>`,
   * which no other fragment's name can begin with, and those of the former `.<pool>-iso-<id>`
   * whose `<id>` holds no `-shard-` (every other fragment's pool name holds its own `-shard-<n>`
   * after its id, so none is taken for this one's).
   */
  async function removeData(id: string): Promise<void> {
    if (!init) throw new Error("the shard is not started");
    // The removal this deletion answers (#252): its marker, read before, is cleared after.
    const epoch = await removalEpoch(id, init.shard);
    const pool = `${FRAGMENTS_KEY}-${id}-shard-${init.shard}`;
    const filesDir = `${FRAGMENTS_KEY}-${id}-files-${init.shard}`;
    const module = (await sqlite3()) as {
      installOpfsSAHPoolVfs(o: { name: string }): Promise<{
        isPaused?(): boolean;
        unpauseVfs?(): Promise<unknown>;
        removeVfs(): Promise<boolean>;
      }>;
    };
    const util = await module.installOpfsSAHPoolVfs({ name: pool });
    if (util.isPaused?.()) await util.unpauseVfs?.();
    await util.removeVfs();
    const root = (await navigator.storage.getDirectory()) as FileSystemDirectoryHandle & {
      keys(): AsyncIterable<string>;
    };
    const names: string[] = [];
    for await (const name of root.keys())
      if (name === filesDir || name === `.${pool}` || isIsolatePoolOf(pool, name)) names.push(name);
    for (const name of names) await root.removeEntry(name, { recursive: true });
    // Done in this shard: a removal another tab asked for is no longer pending here (#252).
    await clearRemoval(id, init.shard, epoch);
  }

  /**
   * The removals with data another tab asked for while this shard did not run, or before it next
   * loads a fragment (statewalker/cellb.dev#252): applied first, so the old data never comes back.
   */
  async function applyPendingRemovals(only?: string): Promise<void> {
    if (!init) return;
    const ids = only
      ? (await removalEpoch(only, init.shard)) !== undefined
        ? [only]
        : []
      : await pendingRemovals(init.shard);
    for (const id of ids) {
      await remove(id);
      if (only) {
        // Before a load: a failure fails the load, so the old data is never served.
        await removeData(id);
        continue;
      }
      // At the shard's start: a failure is reported and its marker kept (tried again at the next
      // start, and before the fragment's next load), never keeping the shard from starting.
      try {
        await removeData(id);
      } catch (err) {
        console.error(
          `cellb: shard ${init.shard}: fragment ${id}'s data not removed yet: ${(err as Error)?.message ?? err}`,
        );
      }
    }
  }

  /** Fragment `id`'s pool in shard `shard`, as the shard names it. */
  const poolOf = (id: string, shard: number) => `${FRAGMENTS_KEY}-${id}-shard-${shard}`;

  /** Whether shard `shard`'s pool of fragment `id` exists (opening it would make it). */
  async function poolExists(id: string, shard: number): Promise<boolean> {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle(`.${poolOf(id, shard)}`).then(
      () => true,
      () => false,
    );
  }

  /**
   * Opens shard `shard`'s pool of fragment `id` in this worker, runs `fn` on it and gives it back.
   * The pool is free only while no shard runs the fragment: opening a held one fails.
   */
  async function withPool<T>(
    id: string,
    shard: number,
    fn: (pool: Awaited<ReturnType<typeof sahpoolOpener>>) => Promise<T> | T,
  ): Promise<T> {
    const pool = await sahpoolOpener((await sqlite3()) as never, { name: poolOf(id, shard) });
    try {
      return await fn(pool);
    } finally {
      pool.release();
    }
  }

  /**
   * Every shard's cell databases of fragment `id` (statewalker/cellb.dev#261): `[file name,
   * bytes]`, the names `exportCells()` gives. Each shard keeps its own alarm index
   * (`__cellb_alarms.sqlite`, the alarms of the objects it owns): the export holds one, every
   * shard's rows in it, as a single runtime keeps it. Another runtime database in several shards'
   * pools (the cron state) is taken from the lowest.
   */
  async function exportPools(msg: FragmentPoolsExport): Promise<[string, Uint8Array][]> {
    const out = new Map<string, Uint8Array>();
    let alarms: unknown[][] | undefined;
    for (let shard = 0; shard < msg.shards; shard++) {
      if (!(await poolExists(msg.id, shard))) continue;
      await withPool(msg.id, shard, (pool) => {
        if (!pool.exportFiles)
          throw new Error("this SQLite WASM build cannot export a pool's files");
        // Each cell opened and closed first: SQLite rolls back a hot journal a crashed commit
        // left, as the export leaves journals out. A file's name is its cell key's.
        for (const [name] of pool.exportFiles())
          if (name !== ALARMS_FILE) pool(name.slice(0, -".sqlite".length)).close();
        for (const [name, bytes] of pool.exportFiles()) {
          if (name === ALARMS_FILE) {
            alarms = [...(alarms ?? []), ...alarmRows(pool(ALARMS_DB))];
          } else if (bytes.byteLength && !out.has(name)) out.set(name, bytes); // empty: no data
        }
      });
    }
    if (alarms?.length) {
      const index = wasmMemoryOpener((await sqlite3()) as never)(ALARMS_DB);
      try {
        writeAlarmRows(index, alarms);
        out.set(ALARMS_FILE, (index as SyncSqlDriver & { image(): Uint8Array }).image());
      } finally {
        index.close();
      }
    }
    return [...out];
  }

  /**
   * Writes exported cell databases into the pools of the shards that own them
   * (`shardOfCellFile`), before the fragment is added; the alarm index's rows go to the index of
   * the shard that owns each object. All are checked first: a pool that already holds cells is
   * refused unless `overwrite`, which replaces each target pool's cells.
   */
  async function importPools(msg: FragmentPoolsImport): Promise<string[]> {
    const byShard = new Map<number, [string, Uint8Array][]>();
    const alarmsByShard = new Map<number, unknown[][]>();
    for (const file of msg.files) {
      if (file[0] === ALARMS_FILE) {
        // A copy in memory, read and closed by alarmRows.
        const index = wasmMemoryOpener((await sqlite3()) as never)(ALARMS_DB);
        (index as SyncSqlDriver & { restore(image: Uint8Array): void }).restore(file[1]);
        for (const row of alarmRows(index)) {
          const shard = shardOf(String(row[2]), msg.shards);
          alarmsByShard.set(shard, [...(alarmsByShard.get(shard) ?? []), row]);
        }
        continue;
      }
      const shard = shardOfCellFile(file[0], msg.shards);
      byShard.set(shard, [...(byShard.get(shard) ?? []), file]);
    }
    // Every shard's pool counts, not only those the files go to: a fragment with cells in any
    // shard is refused without `overwrite`, and with it every shard's old cells go, so no stale
    // object (or its alarm) is left beside the imported ones, as a Node import replaces the
    // whole directory.
    const existing: number[] = [];
    for (let shard = 0; shard < msg.shards; shard++)
      if (await poolExists(msg.id, shard)) existing.push(shard);
    const targets = [
      ...new Set([...byShard.keys(), ...alarmsByShard.keys(), ...(msg.overwrite ? existing : [])]),
    ].sort((a, b) => a - b);
    if (!msg.overwrite)
      for (const shard of existing)
        await withPool(msg.id, shard, (pool) => {
          if (pool.exportFiles?.().length)
            throw new Error(
              `fragment "${msg.id}" already has cells in shard ${shard}: pass { overwrite: true } to replace them`,
            );
        });
    const written: string[] = [];
    for (const shard of targets)
      await withPool(msg.id, shard, async (pool) => {
        if (!pool.importFiles)
          throw new Error("this SQLite WASM build cannot import a pool's files");
        written.push(...(await pool.importFiles(byShard.get(shard) ?? [], { overwrite: true })));
        const rows = alarmsByShard.get(shard);
        if (rows) {
          const index = pool(ALARMS_DB);
          try {
            writeAlarmRows(index, rows);
          } finally {
            index.close();
          }
          written.push(ALARMS_FILE);
        }
      });
    return written;
  }

  // One message at a time: loading a fragment sets the realm's `cloudflare:workers` scope and
  // then imports its bundle, so two loads at once would give the second's scope to the first
  // (its module `env` would be another fragment's). Removals wait for the loads before them.
  // A close does not wait in line: a load that never ends must not keep the shard (and its lock)
  // from the next tab. It refuses what is queued, and a load that finishes after it closes itself.
  let queue: Promise<void> = Promise.resolve();
  let closing = false;
  scope.addEventListener("message", (e: MessageEvent) => {
    const data = e.data as { type?: string } | undefined;
    if (
      ![
        FRAGMENT_SHARD_INIT,
        FRAGMENT_ADD,
        FRAGMENT_REMOVE,
        FRAGMENT_EXPORT,
        FRAGMENT_IMPORT,
        CLOSE,
      ].includes(data?.type ?? "")
    )
      return;
    if (data?.type === CLOSE) {
      closing = true;
      void handle(e, data);
      return;
    }
    queue = queue.then(() => handle(e, data));
  });

  async function handle(e: MessageEvent, data: { type?: string } | undefined): Promise<void> {
    const reply = e.ports[0] as MessagePort;
    try {
      if (data?.type === FRAGMENT_SHARD_INIT) {
        init = data as FragmentShardInit;
        for (const id of init.disabled ?? []) disabled.add(id);
        await applyPendingRemovals();
        service = serveHttpInWorker(serve);
        ready(service);
        return reply.postMessage({ ok: true });
      }
      if (data?.type === FRAGMENT_ADD) {
        await applyPendingRemovals((data as FragmentShardAdd).id);
        const unsupported = await add(data as FragmentShardAdd);
        disabled.delete((data as FragmentShardAdd).id);
        return reply.postMessage({ ok: true, unsupported });
      }
      if (data?.type === FRAGMENT_EXPORT) {
        const files = await exportPools(data as FragmentPoolsExport);
        return reply.postMessage({ ok: true, files });
      }
      if (data?.type === FRAGMENT_IMPORT) {
        const written = await importPools(data as FragmentPoolsImport);
        return reply.postMessage({ ok: true, written });
      }
      if (data?.type === FRAGMENT_REMOVE) {
        const { id, withData, disabled: disabling } = data as FragmentShardRemove;
        if (disabling) disabled.add(id);
        else disabled.delete(id);
        await remove(id);
        if (withData) await removeData(id);
        return reply.postMessage({ ok: true });
      }
      // Closing: the cells move elsewhere, their sockets' clients reconnect there now.
      try {
        CfWebSocket.goAway();
        for (const id of [...fragments.keys()]) await remove(id);
      } finally {
        await service?.close().catch(() => {});
        service = undefined;
      }
      reply.postMessage({ ok: true });
    } catch (err) {
      reply.postMessage({ ok: false, error: String((err as Error)?.stack ?? err) });
    }
  }
}
