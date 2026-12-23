/**
 * A shard worker of the fragment host in a browser (#191; statewalker-root ADR
 * 2026-11-21-fragment-host-and-routing): one worker of the pool the origin's tabs share
 * (`joinFragmentShards`), running every enabled fragment's project side by side, each in a
 * namespace of its own (its OPFS pool and files directory, keyed by the fragment's id).
 *
 *   ServiceWorker:  installProjectRouter(self, { basePath: "/" })   // <base><name>/…
 *   each page:      joinFragmentShards({ name, ingress, shards, spawn, serviceWorker })
 *   shard worker:   serveFragmentShard({ sqlite3 })
 *
 * A page's request reaches the ingress fragment's Worker with its URL unchanged
 * (statewalker/cellb.dev#447): the engine routes no path, the Worker does, as on workerd. A stub's
 * call runs in the shard that owns the object, through the router as any call between shards. A
 * call between shards, `http://cellb.internal/<pool>/<id>/…`, reaches that fragment's cells. A
 * service binding runs its target's entrypoint in this shard (every shard holds every fragment).
 * Fragments share the worker's realm: they are trusted, and each project's bundle reads its own
 * `cloudflare:workers` scope.
 */
import { serveHttpInWorker, type WorkerHttpService } from "@statewalker/webrun-http-browser/sw";
import { sahpoolOpener, wasmMemoryOpener } from "../adapters/wasm-sqlite.js";
import type { CellRuntimeOptions } from "../core/runtime.js";
import { isIsolatePoolOf } from "../isolate/pool-name.js";
import { cellsHttpHandler } from "../transport/cells-http.js";
import { CfWebSocket } from "../ws/server.js";
import { handedOverError, handOverOf } from "./browser-fragment-handovers.js";
import { clearRemoval, pendingRemovals, removalEpoch } from "./browser-fragment-removals.js";
import { browserProjectRuntime } from "./browser-host.js";
import { throughRouter, upgradeOverPort } from "./browser-shards.js";
import {
  FRAGMENT_ADD,
  FRAGMENT_EXPORT,
  FRAGMENT_IMPORT,
  FRAGMENT_REMOVE,
  FRAGMENT_SHARD_INIT,
  FRAGMENTS_STORAGE,
  type FragmentPoolsExport,
  type FragmentPoolsImport,
  type FragmentShardAdd,
  type FragmentShardInit,
  type FragmentShardRemove,
  INTERNAL_ORIGIN,
} from "./browser-tab-protocol.js";
import { hostOf, linkEndpoint, linkTo } from "./fragment-routes.js";
import {
  ALARMS_FILE,
  type MemoryDatabase,
  mergeShardFiles,
  splitShardFiles,
  writeAlarmRows,
} from "./fragment-shard-files.js";
import type { ServicePlacement, ServiceResolver } from "./service-bindings.js";

const CLOSE = "cellb:shard-close";

/** The runtime's alarm index (core/alarms.ts): its cell key (its file: `ALARMS_FILE`). */
const ALARMS_DB = "__cellb/alarms";

interface Loaded {
  host: Awaited<ReturnType<typeof browserProjectRuntime>>;
  handler: (req: Request) => Promise<Response>;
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

  /** One request from the router: a page's, to the ingress Worker, or a call between shards. */
  async function serve(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.host === internalHost) {
      const prefix = `/${encodeURIComponent(init?.pool ?? "")}/`;
      const target = url.pathname.startsWith(prefix)
        ? split(url.pathname.slice(prefix.length))
        : undefined;
      const loaded = target && fragments.get(target.id);
      if (!loaded) return text(503, `cellb: no fragment "${target?.id ?? ""}" in this shard`);
      return upgradeOverPort(await loaded.handler(req));
    }
    const ingress = init?.ingress;
    if (ingress === undefined) return text(404, "cellb: this fragment host has no ingress");
    const loaded = fragments.get(ingress);
    if (!loaded)
      return disabled.has(ingress)
        ? text(503, `cellb: the ingress fragment "${ingress}" is disabled`)
        : text(404, `cellb: the ingress fragment "${ingress}" is not on this host`);
    // As a project's Worker gets a page's request: its URL unchanged, its cookies in, its
    // Set-Cookie out, no control headers.
    return upgradeOverPort(await loaded.handler(req));
  }

  /**
   * Where the service bindings of fragment `caller` find `service` (#192), at each call: in this
   * shard's runtime, which holds every fragment, as a workerd service binding runs its target in
   * the caller's process (its objects are reached through their stubs, wherever they are); on
   * another host by the route table, HTTP to its link endpoint.
   */
  const servicesOf =
    (caller: string): ServiceResolver =>
    (service) => {
      if (closing || !fragments.has(caller))
        return unavailable(`the calling fragment "${caller}" is not active`);
      const host = hostOf(init?.routes, service);
      if (host !== "local") {
        const endpoint = linkEndpoint(host);
        return endpoint
          ? { kind: "link", send: linkTo(endpoint, service, (r) => fetch(r)) }
          : unavailable(`fragment "${service}" is at ${host}, not a link URL`);
      }
      const target = fragments.get(service);
      if (!target) return unavailable(`no fragment "${service}" is active in this shard`);
      return { kind: "runtime", runtime: target.host.runtime };
    };

  /** Loads a fragment; answers what its runtime reports (`unsupported`, `warnings`). */
  async function add(
    msg: FragmentShardAdd,
  ): Promise<{ unsupported: string[]; warnings: string[] }> {
    if (!init) throw new Error("the shard is not started");
    if (closing) throw new Error("the shard is closing");
    const loaded = fragments.get(msg.id)?.host;
    if (loaded) return { unsupported: loaded.unsupported, warnings: loaded.warnings };
    // Handed over (statewalker/cellb.dev#261): another host writes its objects now.
    const handedOver = await handOverOf(msg.id);
    if (handedOver) throw handedOverError(msg.id, handedOver);
    const route = throughRouter(
      init,
      serviceReady,
      `${INTERNAL_ORIGIN}/${encodeURIComponent(init.pool)}/${encodeURIComponent(msg.id)}/`,
    );
    const host = await browserProjectRuntime({
      config: msg.config,
      code: msg.code,
      assetFiles: msg.assetFiles,
      ai: msg.ai,
      browser: msg.browser,
      network: msg.network,
      sqlite3: await sqlite3(),
      // Its own namespace: a pool and a files directory of its own, in every shard.
      pool: `${FRAGMENTS_STORAGE}-${msg.id}-shard-${init.shard}`,
      shardPools: Array.from(
        { length: init.shards },
        (_, i) => `${FRAGMENTS_STORAGE}-${msg.id}-shard-${i}`,
      ),
      filesDir: `${FRAGMENTS_STORAGE}-${msg.id}-files-${init.shard}`,
      isolateScript: opts.isolateScript,
      ownDatabasesScope: init.shards > 1 ? `s${init.shard}` : undefined,
      ...(init.format ? { format: init.format } : {}),
      route,
      services: servicesOf(msg.id),
      serviceName: msg.id,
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
      handler: cellsHttpHandler(host.runtime, { passUpgrades: true }),
    });
    return { unsupported: host.unsupported, warnings: host.warnings };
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
    const pool = `${FRAGMENTS_STORAGE}-${id}-shard-${init.shard}`;
    const filesDir = `${FRAGMENTS_STORAGE}-${id}-files-${init.shard}`;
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
  const poolOf = (id: string, shard: number) => `${FRAGMENTS_STORAGE}-${id}-shard-${shard}`;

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

  /** A database in this worker's memory, for the alarm indexes an export merges or splits. */
  const memory = async () => {
    const opener = wasmMemoryOpener((await sqlite3()) as never);
    return () => opener(ALARMS_DB) as unknown as MemoryDatabase;
  };

  /**
   * Every shard's cell databases of fragment `id` (statewalker/cellb.dev#261): `[path, bytes]`,
   * the names `exportFiles()` gives (workerd's layout's paths in workerd's format). Each shard's
   * alarm index (`__cellb_alarms.sqlite`, or each namespace's `metadata.sqlite`) holds the
   * alarms of the objects it owns: the export holds one, every shard's rows in it, as a single
   * runtime keeps it (`mergeShardFiles`). Another runtime database in several shards' pools is
   * taken from the lowest.
   */
  async function exportPools(msg: FragmentPoolsExport): Promise<[string, Uint8Array][]> {
    const shards: [string, Uint8Array][][] = [];
    for (let shard = 0; shard < msg.shards; shard++) {
      if (!(await poolExists(msg.id, shard))) continue;
      await withPool(msg.id, shard, (pool) => {
        if (!pool.exportFiles)
          throw new Error("this SQLite WASM build cannot export a pool's files");
        // Each database opened and closed first: SQLite rolls back a hot journal a crashed
        // commit left, as the export leaves journals out. A flat name is its cell key's; a
        // layout's path (`<uniqueKey>/<id>.sqlite`) is opened by its path.
        for (const [name] of pool.exportFiles())
          if (name !== ALARMS_FILE && name.endsWith(".sqlite"))
            (name.includes("/")
              ? pool.openPath(name)
              : pool(name.slice(0, -".sqlite".length))
            ).close();
        shards.push(pool.exportFiles());
      });
    }
    return mergeShardFiles(shards, await memory());
  }

  /**
   * Writes exported cell databases into the pools of the shards that own them
   * (`splitShardFiles`), before the fragment is added; each alarm's row goes to the index of the
   * shard that owns its object. All are checked first: a pool that already holds cells is
   * refused unless `overwrite`, which replaces each target pool's cells.
   */
  async function importPools(msg: FragmentPoolsImport): Promise<string[]> {
    const { files: byShard, alarms: alarmsByShard } = splitShardFiles(
      msg.files,
      msg.shards,
      await memory(),
    );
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
    const written = new Set<string>();
    for (const shard of targets)
      await withPool(msg.id, shard, async (pool) => {
        if (!pool.importFiles)
          throw new Error("this SQLite WASM build cannot import a pool's files");
        for (const n of await pool.importFiles(byShard.get(shard) ?? [], { overwrite: true }))
          written.add(n);
        const rows = alarmsByShard.get(shard);
        if (rows) {
          const index = pool(ALARMS_DB);
          try {
            writeAlarmRows(index, rows);
          } finally {
            index.close();
          }
          written.add(ALARMS_FILE);
        }
      });
    return [...written];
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
        const { unsupported, warnings } = await add(data as FragmentShardAdd);
        disabled.delete((data as FragmentShardAdd).id);
        return reply.postMessage({ ok: true, unsupported, warnings });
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
