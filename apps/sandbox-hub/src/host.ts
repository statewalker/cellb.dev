// The hub as a host: the deployable folders sandbox tabs ship to it, run on CellB in this Node
// process and served to the mesh's members. The same folder runs on Cloudflare (wrangler deploy),
// celld and CellB anywhere: here it is CellB, and the mesh is the network.
//
//   PUT    /host/apps/<name>   { files: { "/worker.js": base64, … }, public?, replaceData? }  deploy
//          (deployer, admin; files under /.cellb-data/ seed the app's data on its first deploy, or
//          replace it with replaceData)
//   DELETE /host/apps/<name>                                          take down (publisher, admin)
//   GET    /host/apps                                                 what is hosted (viewer and up)
//   *      /apps/<name>/…                                             the app itself (viewer and up)
//
// Each deploy is a new release folder; the app's Durable Objects keep their data across releases
// (<dir>/<name>/data). A release that does not load leaves the previous one serving.

import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import type { FetchHandler } from "@statewalker/httpeers-core";
import { lookupPeer } from "@statewalker/httpeers-core";

interface Loaded {
  fetch(request: Request): Promise<Response>;
  close(): Promise<void>;
}
export interface HostedApp {
  name: string;
  release: string;
  deployedAt: number;
  by: string | null;
  files: number;
  bytes: number;
  /** Served by the public gateway too, to people who are not members. */
  public?: boolean;
  /** The app's data folder under its directory (default "data"): a new one per data deploy. */
  data?: string;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
/**
 * A database of a data directory under .cellb-data/: celld's flat `<Class>_<id>.sqlite`, or
 * workerd's layout (`<namespace>/<id>.sqlite`, `<namespace>/metadata.sqlite`, a facet's
 * `<id>.<n>.sqlite` or `<id>.facets`, a service's `kv/KVNamespace/<id>.sqlite`).
 */
const SEED_FILE = /^\.cellb-data\/(?:[\w~-][\w.~-]*\/){0,2}[\w~-][\w.~-]*\.(?:sqlite|facets)$/;
/** A database file of a data directory, or SQLite's files beside one. */
const DATABASE = /\.(?:sqlite(?:-journal|-wal|-shm)?|facets)$/;
const MAX_BYTES = 64 * 1024 * 1024;
const KEEP_RELEASES = 3;

export function createAppHost(opts: {
  dir: string;
  log?: (line: string) => void;
  /** Whether a peer is an admin of the mesh: it may replace or take down anyone's app. */
  isAdmin?: (peerId: string) => boolean;
  /** Loads a deployable folder (default: @statewalker/cellb/node's loadProject). */
  load?: (dir: string, data: string) => Promise<Loaded>;
}) {
  const log = opts.log ?? ((l: string) => console.log(l));
  const load =
    opts.load ??
    (async (dir: string, data: string) => {
      const { loadProject } = await import("@statewalker/cellb/node");
      return loadProject(dir, { data });
    });
  const apps = new Map<string, { meta: HostedApp; project: Loaded }>();
  let queue = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>) => {
    const next = queue.then(fn, fn);
    queue = next.then(
      () => {},
      () => {},
    );
    return next;
  };

  async function start(name: string, meta: HostedApp) {
    const project = await load(
      join(opts.dir, name, meta.release),
      join(opts.dir, name, meta.data ?? "data"),
    );
    const before = apps.get(name);
    apps.set(name, { meta, project });
    await before?.project.close().catch(() => {});
  }

  async function restore() {
    await mkdir(opts.dir, { recursive: true });
    for (const name of await readdir(opts.dir)) {
      try {
        const meta = JSON.parse(
          await readFile(join(opts.dir, name, "app.json"), "utf8"),
        ) as HostedApp;
        await start(name, meta);
        log(`host: ${name} (${meta.release}) serving`);
      } catch (err) {
        log(`host: ${name} not restored: ${(err as Error).message}`);
      }
    }
  }

  /** An app belongs to the peer that deployed it first; admins may replace or remove any. */
  async function mayChange(name: string, by: string | null) {
    // The owner from the app as it runs, or as it was saved (an app that did not restore).
    const owner =
      apps.get(name)?.meta.by ??
      (await readFile(join(opts.dir, name, "app.json"), "utf8")
        .then((t) => (JSON.parse(t) as HostedApp).by)
        .catch(() => null));
    if (!owner || by === owner || (by && opts.isAdmin?.(by))) return;
    throw new HttpError(403, `${name} was deployed by another member (${owner})`);
  }

  async function deploy(
    name: string,
    files: Record<string, string>,
    by: string | null,
    isPublic = false,
    replaceData = false,
  ) {
    if (!NAME.test(name))
      throw new HttpError(400, "a name is lowercase letters, digits and dashes");
    await mayChange(name, by);
    const entries = Object.entries(files);
    // The preview's data: a data directory's databases under .cellb-data/, laid out as CellB keeps
    // them (workerd's `<namespace>/<id>.sqlite`, or celld's flat `<Class>_<id>.sqlite`), nothing
    // else there.
    const seedFiles: string[] = [];
    for (const [path] of entries) {
      const rel = normalize(path).replace(/^\/+/, "");
      if (!rel.startsWith(".cellb-data/")) continue;
      if (!SEED_FILE.test(rel))
        throw new HttpError(
          400,
          `${path}: .cellb-data/ holds a data directory's databases only (<cell>.sqlite, <namespace>/<id>.sqlite)`,
        );
      seedFiles.push(rel);
    }
    if (!entries.some(([p]) => p === "/wrangler.json" || p === "/wrangler.jsonc"))
      throw new HttpError(
        400,
        "not a deployable folder: no wrangler.json (Ship → Build makes one)",
      );
    const release = `r${Date.now().toString(36)}`;
    const root = join(opts.dir, name, release);
    const bytes = 0;
    try {
      let bytes = 0;
      for (const [path, b64] of entries) {
        const rel = normalize(path).replace(/^\/+/, "");
        if (!rel || rel.startsWith("..")) throw new HttpError(400, `bad path ${path}`);
        const data = Buffer.from(b64, "base64");
        bytes += data.length;
        if (bytes > MAX_BYTES) throw new HttpError(413, `more than ${MAX_BYTES} bytes`);
        await mkdir(dirname(join(root, rel)), { recursive: true });
        await writeFile(join(root, rel), data);
      }
    } catch (err) {
      // Nothing half-written stays behind (a bad path, a size over the limit, a disk error).
      await rm(root, { recursive: true, force: true });
      throw err;
    }
    const meta: HostedApp = {
      name,
      release,
      deployedAt: Date.now(),
      by,
      files: entries.length,
      bytes,
      public: isPublic,
    };
    // The preview's data (Ship with "the preview's data": .cellb-data/) seeds the app's data on its
    // first deploy, or replaces its databases when asked. It goes to a NEW data folder, a copy of
    // the current one (R2 objects and all) with the databases replaced: the new release starts on
    // it while the old one keeps serving, and the old folder goes only once the new one runs.
    const current = apps.get(name)?.meta.data ?? (await savedData(name));
    const currentDir = join(opts.dir, name, current);
    // A database anywhere in it: workerd's layout keeps them in directories.
    const hasData = await readdir(currentDir, { recursive: true })
      .then((names) => names.some((n) => n.endsWith(".sqlite")))
      .catch(() => false);
    let freshData: string | undefined;
    if (seedFiles.length && (replaceData || !hasData)) {
      freshData = `data-${release}`;
      const dir = join(opts.dir, name, freshData);
      try {
        await mkdir(dir, { recursive: true });
        // Its other files (R2's objects and all), not its databases, nor the directories they
        // leave empty: the seed's layout alone tells the storage format of the new data.
        for (const rel of await readdir(currentDir, { recursive: true }).catch(() => [])) {
          const from = join(currentDir, rel);
          if (DATABASE.test(rel) || !(await stat(from)).isFile()) continue;
          await mkdir(dirname(join(dir, rel)), { recursive: true });
          await copyFile(from, join(dir, rel));
        }
        for (const rel of seedFiles) {
          const to = join(dir, rel.slice(".cellb-data/".length));
          await mkdir(dirname(to), { recursive: true });
          await copyFile(join(root, rel), to);
        }
      } catch (err) {
        await rm(dir, { recursive: true, force: true });
        await rm(root, { recursive: true, force: true });
        throw err;
      }
    }
    meta.data = freshData ?? current;
    try {
      await start(name, meta);
    } catch (err) {
      await rm(root, { recursive: true, force: true });
      if (freshData) await rm(join(opts.dir, name, freshData), { recursive: true, force: true });
      throw new HttpError(422, `the release did not load: ${(err as Error).message}`);
    }
    if (freshData) {
      // The old release is closed (start): its data folder goes.
      if (current !== freshData) await rm(currentDir, { recursive: true, force: true });
      log(`host: ${name}'s databases ${hasData ? "replaced" : "seeded"} from the deploy`);
    }
    await writeFile(join(opts.dir, name, "app.json"), `${JSON.stringify(meta, null, 2)}\n`);
    // Older releases go, the last few stay (a manual rollback is editing app.json).
    const releases = (await readdir(join(opts.dir, name)))
      .filter((d) => /^r[0-9a-z]+$/.test(d))
      .sort();
    for (const old of releases.slice(0, Math.max(0, releases.length - KEEP_RELEASES)))
      await rm(join(opts.dir, name, old), { recursive: true, force: true });
    log(`host: ${name} deployed (${release}, ${entries.length} files${by ? `, by ${by}` : ""})`);
    return meta;
  }

  /** The data folder app.json names (an app not running), or the default. */
  async function savedData(name: string): Promise<string> {
    return readFile(join(opts.dir, name, "app.json"), "utf8")
      .then((t) => (JSON.parse(t) as HostedApp).data ?? "data")
      .catch(() => "data");
  }

  async function remove(name: string, by: string | null, operator = false) {
    const app = apps.get(name);
    if (!app) return false;
    if (!operator) await mayChange(name, by);
    apps.delete(name);
    await app.project.close().catch(() => {});
    await rm(join(opts.dir, name), { recursive: true, force: true });
    log(`host: ${name} taken down`);
    return true;
  }

  const hostApi: FetchHandler = async (request) => {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/host\/apps(?:\/([^/]+))?\/?$/);
    try {
      if (!m) throw new HttpError(404, "not found");
      if (!m[1] && request.method === "GET")
        return Response.json([...apps.values()].map((a) => a.meta));
      if (m[1] && request.method === "PUT") {
        const body = JSON.parse(await readLimited(request, Math.ceil(MAX_BYTES * 1.4))) as {
          files?: Record<string, string>;
          public?: boolean;
          replaceData?: boolean;
        };
        if (!body.files) throw new HttpError(400, "expected { files: { path: base64 } }");
        const by = peerOf(request);
        return Response.json(
          await serial(() =>
            deploy(
              m[1],
              body.files as Record<string, string>,
              by,
              body.public === true,
              body.replaceData === true,
            ),
          ),
        );
      }
      if (m[1] && request.method === "DELETE")
        return (await serial(() => remove(m[1], peerOf(request))))
          ? Response.json({ removed: m[1] })
          : Response.json({ error: "no such app" }, { status: 404 });
      throw new HttpError(405, "method not allowed");
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      return Response.json({ error: (err as Error).message }, { status });
    }
  };

  const appsMount: FetchHandler = async (request) => {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/apps\/([^/]+)(\/.*)?$/);
    if (!m) return Response.json([...apps.keys()]);
    const app = apps.get(m[1]);
    if (!app) return Response.json({ error: `no app ${m[1]}` }, { status: 404 });
    if (!m[2]) return new Response(null, { status: 302, headers: { location: `${m[1]}/` } });
    // The app sees its own URL space, as on any host.
    const init: RequestInit = { method: request.method, headers: request.headers };
    if (request.method !== "GET" && request.method !== "HEAD")
      init.body = await request.arrayBuffer();
    try {
      return await app.project.fetch(new Request(`http://${m[1]}.app${m[2]}${url.search}`, init));
    } catch (err) {
      return Response.json({ error: String((err as Error).message ?? err) }, { status: 502 });
    }
  };

  return {
    restore,
    deploy: (name: string, files: Record<string, string>, by: string | null = null) =>
      serial(() => deploy(name, files, by)),
    /** By the operator (the hub's CLI): any app. */
    remove: (name: string) => serial(() => remove(name, null, true)),
    list: () => [...apps.values()].map((a) => a.meta),
    mounts: { "/host": hostApi, "/apps": appsMount } as Record<string, FetchHandler>,
    async close() {
      for (const a of apps.values()) await a.project.close().catch(() => {});
      apps.clear();
    },
  };
}

const peerOf = (request: Request) => {
  const peer = lookupPeer(request);
  return typeof peer === "string" ? peer : null;
};

/** The body as text, refused (413) once it passes `max` bytes: never read whole first. */
async function readLimited(request: Request, max: number): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > max) throw new HttpError(413, `more than ${max} bytes`);
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, `more than ${max} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
