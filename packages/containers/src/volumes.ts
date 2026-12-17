// The `files` capability of ctx.container (statewalker/statewalker-root#424): a spec's `volumes`,
// each a FilesApi, become mounts of the engine underneath. Each FilesApi is registered in the
// HostMounts its guests reach (installHostFiles on the Wasmer client's thread, or serveHostFiles
// for an engine in a worker), read-only where the capability says so, rooted at its `root`, and
// released with the container. Every file operation of the guest on the mount is then a call to
// that FilesApi, made on the thread that holds `mounts`: nothing is copied in.
import type { FileInfo, FilesApi } from "@statewalker/webrun-files";
import { normalizePath } from "@statewalker/webrun-files";
import type { ContainerEngine, ContainerHandle, ContainerSpec } from "./engine.ts";
import type { HostMounts } from "./files/bridge.ts";

export interface VolumeEngineOptions {
  /**
   * The mounts the engine's guests reach (installHostFiles(mounts), or serveHostFiles(port,
   * mounts) for an engine in a worker): each volume is registered there while its container runs.
   */
  mounts: HostMounts;
}

/**
 * `engine`, mounting a spec's `volumes` (FilesApi mounts: the `files` capability). It says so
 * (`volumes: true`), which is how `ctx.container.capabilities` lists `files`. A spec without
 * volumes reaches `engine` unchanged.
 */
export function volumeContainerEngine(
  engine: ContainerEngine,
  opts: VolumeEngineOptions,
): ContainerEngine {
  return {
    volumes: true,
    get running() {
      return engine.running;
    },
    close: () => engine.close(),
    ...(engine.checkIntercept && {
      checkIntercept: async (rule) => engine.checkIntercept?.(rule),
    }),
    async start(spec: ContainerSpec): Promise<ContainerHandle> {
      const { volumes, ...rest } = spec;
      if (!volumes?.length) return engine.start(rest);
      const ids: number[] = [];
      const release = () => {
        for (const id of ids.splice(0)) opts.mounts.remove(id);
      };
      const mounts = [...(rest.mounts ?? [])];
      try {
        for (const v of volumes) {
          const files = v.root === undefined ? v.files : rootedFilesApi(v.files, v.root);
          const id = opts.mounts.add(files, { readOnly: !!v.readOnly });
          ids.push(id);
          mounts.push({ path: v.path, id, ...(v.readOnly && { readOnly: true }) });
        }
      } catch (e) {
        release();
        throw e;
      }
      let handle: ContainerHandle;
      try {
        handle = await engine.start({ ...rest, mounts });
      } catch (e) {
        release();
        throw e;
      }
      void handle
        .monitor()
        .catch(() => {})
        .then(release);
      return handle;
    },
  };
}

/** The refusal of an engine that cannot mount FilesApi volumes itself. */
export function volumesRefused(): Error {
  return new Error(
    "this engine cannot mount files capabilities: wrap it with volumeContainerEngine(engine, { mounts })",
  );
}

const fsError = (code: string, message: string) => Object.assign(new Error(message), { code });

/**
 * `files` seen from its folder `root`: `/` is `root`, and nothing above it is reachable (a path
 * that climbs above `/` is refused with EACCES).
 */
export function rootedFilesApi(files: FilesApi, root: string): FilesApi {
  const base = normalizePath(root).replace(/\/+$/, "");
  if (base === "") return files;
  const inner = (path: string) => {
    let p: string;
    try {
      p = normalizePath(path);
    } catch {
      throw fsError("EACCES", `${path}: outside the mount`);
    }
    return p === "/" ? base : `${base}${p}`;
  };
  const outer = (path: string) => {
    const p = normalizePath(path);
    return p === base ? "/" : p.startsWith(`${base}/`) ? p.slice(base.length) : p;
  };
  // a path outside the root is refused when the call runs: a rejected promise, a failed iteration
  const view: FilesApi = {
    async *read(path, options) {
      yield* files.read(inner(path), options);
    },
    write: async (path, content) => files.write(inner(path), content),
    mkdir: async (path) => files.mkdir(inner(path)),
    async *list(path, options) {
      const after = options?.after === undefined ? {} : { after: inner(options.after) };
      for await (const info of files.list(inner(path), { ...options, ...after }))
        yield { ...info, path: outer(info.path) } as FileInfo;
    },
    stats: async (path) => files.stats(inner(path)),
    exists: async (path) => files.exists(inner(path)),
    remove: async (path) => files.remove(inner(path)),
    move: async (source, target) => files.move(inner(source), inner(target)),
    copy: async (source, target) => files.copy(inner(source), inner(target)),
  };
  if (files.createExclusive) {
    const create = files.createExclusive.bind(files);
    view.createExclusive = async (path, content) => create(inner(path), content);
  }
  return view;
}
