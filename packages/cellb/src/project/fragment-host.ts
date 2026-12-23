// The fragment host on Node (#191; statewalker-root ADR 2026-11-21-fragment-host-and-routing):
// one runtime holding the server halves of many fragments, each a wrangler.jsonc project of its
// own, loaded side by side.
//
// The host routes no URL path (statewalker/cellb.dev#447), as workerd routes none: every request
// goes to its ingress fragment's Worker, with its URL unchanged, as a workerd socket names a
// service. That Worker, the client's code, reaches the other fragments through service bindings
// and their objects through getByName. The same Workers answer alike on workerd.
//
// Each project is loaded with `loadProject` into a namespace of its own: its data directory
// `<data>/fragments/<id>/` (SQLite cells, files, the runtime's own databases), or its own memory.
// So two projects may use the same Worker name, Durable Object classes and binding names without
// sharing a cell, a KV namespace, a D1 database, a queue or a bucket. A single-project host's data
// at the top of `<data>` is never touched.
//
// Projects share the process's realm (fragments are trusted). A project loaded from its sources
// gets its own `cloudflare:workers` scope; a built folder (`cellb build`) reads the process's
// globals instead, so the host refuses it.
import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  BUILD_MANIFEST,
  isFilesApi,
  type LoadedProject,
  type ProjectSource,
} from "./built-project.js";
import {
  type CellFile,
  exportCellFiles,
  type HandOver,
  handedOver,
  type ImportReport,
  importCellFiles,
  reactivateCellFiles,
} from "./cell-files.js";
import {
  type FragmentRoutes,
  hostOf,
  linkEndpoint,
  linkTarget,
  linkTo,
} from "./fragment-routes.js";
import { loadProject, localDir, type NodeLoadProjectOptions } from "./node-load.js";
import {
  isServiceCall,
  type ServicePlacement,
  type ServiceResolver,
  serveServiceCall,
} from "./service-bindings.js";

/**
 * A fragment id: a path segment of lowercase letters, digits, `.`, `_` and `-`, at most 128
 * characters. Lowercase, so no two ids share a data directory on a case-insensitive filesystem.
 */
const FRAGMENT_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export interface FragmentHostOptions
  extends Omit<NodeLoadProjectOptions, "data" | "bucket" | "services" | "serviceName"> {
  /**
   * Where the fragments keep their data: each one under `<data>/fragments/<id>/`. Default:
   * memory, each project its own.
   */
  readonly data?: string;
  /**
   * The fragment whose Worker takes every request of `fetch`, with its URL unchanged
   * (statewalker/cellb.dev#447), as a workerd socket names a service. Default: none (404).
   */
  readonly ingress?: string;
  /**
   * Where fragments this host does not serve are (#192): a project's service binding to one of
   * them goes there over HTTP, to the other host's link endpoint (`url:<endpoint>`, where it
   * mounts `serveLink`). Read at each call, so a function may answer from a table that changes.
   * Default: every fragment is local.
   */
  readonly routes?: FragmentRoutes;
  /** How service calls reach other hosts. */
  readonly remote?: {
    /** Sends a request to another host. Default: `fetch`. */
    readonly fetch?: (request: Request) => Promise<Response>;
  };
}

/** A project the host holds. */
export interface HostedFragment {
  readonly id: string;
  /** What its configuration declares that this host does not support, for this project only. */
  readonly unsupported: readonly string[];
  /** What CellB runs differently from workerd for this project (`ProjectRuntime.warnings`). */
  readonly warnings: readonly string[];
  readonly runtime: LoadedProject["runtime"];
}

export interface FragmentHost {
  /**
   * Load a project's sources as the fragment `id`, while the host runs. Rejects, with nothing
   * added, for an id in use or not a fragment id, or a built folder.
   */
  add(id: string, source: ProjectSource): Promise<HostedFragment>;
  /**
   * Stop a fragment's objects and drop it from the host. Its data is kept, unless `withData`:
   * then `<data>/fragments/<id>/` is deleted too (statewalker-root#261).
   */
  remove(id: string, options?: { withData?: boolean }): Promise<void>;
  /**
   * Stop a fragment's objects and keep it as disabled (statewalker-root#259): bindings to it are
   * unavailable, and while it is the ingress, requests answer 503. Its data is kept.
   */
  disable(id: string): Promise<void>;
  /** Load a disabled fragment again, from the source and options it was added with. */
  enable(id: string): Promise<HostedFragment>;
  /** Its state, or undefined for a fragment the host does not have. */
  state(id: string): "enabled" | "disabled" | undefined;
  /** The fragments the host has, enabled or disabled, in the order they were added. */
  ids(): string[];
  project(id: string): HostedFragment | undefined;
  /**
   * Any request: to the ingress fragment's Worker `fetch`, with its URL unchanged. 404 without an
   * ingress or while it is not on the host; 503 while it is disabled.
   */
  fetch(request: Request): Promise<Response>;
  /**
   * What another host's service bindings call (#192): the calls to the fragments' entrypoints,
   * each naming its fragment in a header, whatever the URL it was mounted at. Mount it only behind
   * an authenticated link: it runs the methods of every fragment's entrypoints.
   */
  serveLink(request: Request): Promise<Response>;
  /**
   * A fragment's data, to move it to another host (#199): every file of `<data>/fragments/<id>/`,
   * for `importData` there. Only while the fragment is not running (disabled, or not on the
   * host), so no database is read half written; a fragment that never wrote anything has none.
   * With `handOver` the data is marked as handed over first: the fragment cannot be enabled or
   * added here again until `reactivate(id)`, or `remove(id, { withData: true })` deletes it.
   */
  exportData(id: string, options?: { handOver?: boolean | HandOver }): Promise<CellFile[]>;
  /**
   * Writes a fragment's exported data into `<data>/fragments/<id>/`, before it is added or while
   * it is disabled. Refuses a fragment that holds data (or a hand-over marker) unless
   * `overwrite`, which replaces it; writes nothing when it refuses.
   */
  importData(
    id: string,
    files: readonly CellFile[],
    options?: { overwrite?: boolean },
  ): Promise<ImportReport>;
  /** The hand-over of a fragment's data here, or undefined when it was not handed over. */
  handedOver(id: string): HandOver | undefined;
  /**
   * Lifts a hand-over (a Move rolled back): the fragment's kept data is its own again. A fragment
   * on the host is enabled with it; returns it, or undefined for one not on the host.
   */
  reactivate(id: string): Promise<HostedFragment | undefined>;
  /** Remove every fragment. */
  close(): Promise<void>;
}

/**
 * Whether a source is a built folder (`cellb build`), which reads the process's globals. A local
 * folder (a path, or a `file:` URL as a string or a URL) is read as `loadProject` reads it; any
 * other URL is a built folder on Node.
 */
async function isBuilt(source: ProjectSource): Promise<boolean> {
  if (isFilesApi(source)) return (await source.stats?.(`/${BUILD_MANIFEST}`)) !== undefined;
  const dir = localDir(source);
  return dir === undefined || existsSync(join(dir, BUILD_MANIFEST));
}

const notFound = (message: string) =>
  new Response(message, { status: 404, headers: { "content-type": "text/plain" } });

const unavailable = (reason: string): ServicePlacement => ({ kind: "unavailable", reason });

/** Creates a fragment host: one runtime serving many projects, reached through its ingress. */
export function createFragmentHost(options: FragmentHostOptions = {}): FragmentHost {
  const { data, routes, remote, ingress, ...loadOptions } = options;
  if (ingress !== undefined && !FRAGMENT_ID.test(ingress))
    throw new Error(
      `ingress: "${ingress}" is not a fragment id: lowercase letters, digits, ".", "_", "-"`,
    );

  /** Where the service bindings of the fragment `caller` find `service`, at each call. */
  const servicesOf =
    (caller: string): ServiceResolver =>
    (service) => {
      if (closed || !loaded.has(caller))
        return unavailable(`the calling fragment "${caller}" is not active`);
      const host = hostOf(routes, service);
      if (host === "local") {
        const held = loaded.get(service);
        return held
          ? { kind: "runtime", runtime: held.project.runtime }
          : unavailable(`no fragment "${service}" is active on this host`);
      }
      const endpoint = linkEndpoint(host);
      if (!endpoint) return unavailable(`fragment "${service}" is at ${host}, not a link URL`);
      return { kind: "link", send: linkTo(endpoint, service, remote?.fetch ?? ((r) => fetch(r))) };
    };
  const loaded = new Map<string, { fragment: HostedFragment; project: LoadedProject }>();
  // Adds in flight, by id: a remove or a close during one cancels it (it closes its project).
  const adding = new Map<string, { cancelled?: string; done: Promise<unknown> }>();
  // Removals in flight, by id: an add of the same id waits for them (its data may be deleted).
  const removing = new Map<string, Promise<void>>();
  // Every fragment the host has, in the order added: its state and what it was added from.
  const known = new Map<string, { state: "enabled" | "disabled"; source: ProjectSource }>();
  let closed = false;

  async function add(id: string, source: ProjectSource): Promise<HostedFragment> {
    if (closed) throw new Error("the fragment host is closed");
    if (!FRAGMENT_ID.test(id))
      throw new Error(`"${id}" is not a fragment id: lowercase letters, digits, ".", "_", "-"`);
    if (loaded.has(id) || adding.has(id) || known.has(id))
      throw new Error(`"${id}" is already on this host`);
    const fragment = await start(id, source);
    known.set(id, { state: "enabled", source });
    return fragment;
  }

  async function start(id: string, source: ProjectSource): Promise<HostedFragment> {
    // A removal of the same id still deleting its data: after it (never a yield otherwise, so an
    // add registers at once and a remove or close during it can cancel it).
    const removal = removing.get(id);
    if (removal) await removal.catch(() => {});
    if (adding.has(id)) throw new Error(`"${id}" is already being added`);
    const pending: { cancelled?: string; done: Promise<unknown> } = { done: Promise.resolve() };
    adding.set(id, pending);
    const work = load(id, source, pending);
    pending.done = work.catch(() => {});
    try {
      return await work;
    } finally {
      adding.delete(id);
    }
  }

  async function load(
    id: string,
    source: ProjectSource,
    pending: { cancelled?: string },
  ): Promise<HostedFragment> {
    if (await isBuilt(source))
      throw new Error(
        `"${id}": a built folder reads the process's globals (one per process); load its source folder`,
      );
    const project = await loadProject(source, {
      ...loadOptions,
      // Its text vars in a process.env of its own, apart from the other projects' (#242).
      processEnv: "own",
      services: servicesOf(id),
      serviceName: id,
      ...(data !== undefined ? { data: join(data, "fragments", id) } : {}),
    });
    if (pending.cancelled) {
      await project.close();
      throw new Error(`"${id}" was ${pending.cancelled} while it was being added`);
    }
    const fragment: HostedFragment = Object.freeze({
      id,
      unsupported: Object.freeze([...project.unsupported]),
      warnings: Object.freeze([...project.warnings]),
      runtime: project.runtime,
    });
    loaded.set(id, { fragment, project });
    return fragment;
  }

  async function remove(id: string, { withData = false } = {}): Promise<void> {
    // Its folder is `<data>/fragments/<id>`: only a fragment id names one (never `..`, `""`).
    if (withData && !FRAGMENT_ID.test(id))
      throw new Error(`"${id}" is not a fragment id: lowercase letters, digits, ".", "_", "-"`);
    const done = (async () => {
      known.delete(id);
      await stop(id, "removed");
      // Its project is closed (its databases with it): its folder can go, before the id can be
      // added again (an add waits for `removing`).
      if (withData && data !== undefined) {
        const folder = join(data, "fragments", id);
        if (dirname(folder) !== join(data, "fragments"))
          throw new Error(`"${id}": not a folder of its own`);
        rmSync(folder, { recursive: true, force: true });
      }
    })();
    removing.set(id, done);
    try {
      await done;
    } finally {
      if (removing.get(id) === done) removing.delete(id);
    }
  }

  async function disable(id: string): Promise<void> {
    const entry = known.get(id);
    if (!entry) throw new Error(`"${id}" is not on this host`);
    if (entry.state === "disabled") {
      // An enable still loading it: cancelled (it rejects), so the fragment stays disabled.
      if (adding.has(id)) await stop(id, "disabled");
      return;
    }
    // Unrouted first (503), then stopped.
    entry.state = "disabled";
    await stop(id, "disabled");
  }

  async function enable(id: string): Promise<HostedFragment> {
    const entry = known.get(id);
    if (!entry) throw new Error(`"${id}" is not on this host`);
    const held = loaded.get(id);
    if (entry.state === "enabled" && held) return held.fragment;
    if (closed) throw new Error("the fragment host is closed");
    const fragment = await start(id, entry.source);
    // Removed while it loaded: it does not stay running.
    if (known.get(id) !== entry) {
      await stop(id, "removed");
      throw new Error(`"${id}" was removed while it was being enabled`);
    }
    entry.state = "enabled";
    return fragment;
  }

  async function stop(id: string, why: string): Promise<void> {
    const pending = adding.get(id);
    if (pending) {
      pending.cancelled = why;
      await pending.done;
    }
    const held = loaded.get(id);
    if (!held) return;
    // Unrouted first, so no new request reaches it while it stops.
    loaded.delete(id);
    await held.project.close();
  }

  /** A request to the ingress fragment's Worker, its URL unchanged. */
  async function fetchIngress(request: Request): Promise<Response> {
    if (ingress === undefined) return notFound("this fragment host has no ingress");
    const held = loaded.get(ingress);
    if (!held)
      return known.get(ingress)?.state === "disabled"
        ? new Response(`the ingress fragment "${ingress}" is disabled`, {
            status: 503,
            headers: { "content-type": "text/plain" },
          })
        : notFound(`the ingress fragment "${ingress}" is not on this host`);
    return held.project.runtime.fetch(request);
  }

  /** `<data>/fragments/<id>`: refuses a host without a data directory and a non-fragment id. */
  function folderOf(id: string): string {
    if (!FRAGMENT_ID.test(id))
      throw new Error(`"${id}" is not a fragment id: lowercase letters, digits, ".", "_", "-"`);
    if (data === undefined)
      throw new Error("the fragment host keeps its data in memory: give it a data directory");
    return join(data, "fragments", id);
  }

  /** Refuses a fragment that runs, or is being added, enabled or removed. */
  function assertStopped(id: string, what: string): void {
    if (loaded.has(id) || adding.has(id) || removing.has(id) || known.get(id)?.state === "enabled")
      throw new Error(`"${id}" is running: disable it before you ${what} its data`);
  }

  return {
    add,
    remove,
    async exportData(id, { handOver } = {}) {
      const folder = folderOf(id);
      assertStopped(id, "export");
      return exportCellFiles(folder, { handOver });
    },
    async importData(id, files, { overwrite } = {}) {
      const folder = folderOf(id);
      assertStopped(id, "import");
      return importCellFiles(folder, files, { overwrite });
    },
    handedOver: (id) =>
      data !== undefined && FRAGMENT_ID.test(id) ? handedOver(folderOf(id)) : undefined,
    async reactivate(id) {
      reactivateCellFiles(folderOf(id));
      return known.has(id) ? enable(id) : undefined;
    },
    disable,
    enable,
    state: (id) => known.get(id)?.state,
    ids: () => [...known.keys()],
    project: (id) => loaded.get(id)?.fragment,
    fetch: fetchIngress,
    async serveLink(request) {
      if (!isServiceCall(request))
        return new Response("not a service call", {
          status: 400,
          headers: { "content-type": "text/plain" },
        });
      const id = linkTarget(request);
      return serveServiceCall(
        request,
        id !== undefined ? loaded.get(id)?.project.runtime : undefined,
        `no fragment "${id ?? ""}" is active on this host`,
      );
    },
    async close() {
      closed = true;
      for (const id of [...adding.keys(), ...loaded.keys()]) await stop(id, "closed");
      known.clear();
    },
  };
}
