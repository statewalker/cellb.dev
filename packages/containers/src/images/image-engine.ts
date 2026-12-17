// An engine that starts containers from app images (ContainerSpec's `image`, a commit id): the
// image's composed FilesApi is registered in the HostMounts the engine's guests reach (the
// shared-memory bridge, in the guest's process), mounted read-only, and released with the
// container.
import type { FilesApi } from "@statewalker/webrun-files";
import type { ContainerEngine, ContainerHandle, ContainerSpec } from "../engine.ts";
import type { HostMounts } from "../files/bridge.ts";
import { type ImageConfig, imageContainerSpec } from "./image-spec.ts";

/** An image opened for mounting: its composed files and its config. */
export interface OpenedImage {
  /** The image's files, composed from its layers (read-only) */
  files: FilesApi;
  config: ImageConfig;
  /** Called once no container uses the image any more */
  close?(): void | Promise<void>;
}

/**
 * Opens an image by its commit id: from a git repository on this thread (`gitImages`), or from
 * another process over a MessagePort (`remoteImages`).
 */
export type ImageSource = (commit: string) => Promise<OpenedImage>;

/** A SHA-1 or SHA-256 object id: images are mounted by commit id, never by a ref name. */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface ImageEngineOptions {
  /** Opens an image by commit id */
  images: ImageSource;
  /**
   * The mounts the engine's guests reach (installHostFiles(mounts), or serveHostFiles(port,
   * mounts) for an engine in a worker): the image is registered there, read-only.
   */
  mounts: HostMounts;
}

/**
 * `engine`, starting a spec with an `image` from that image: `images(commit)` gives its files,
 * registered read-only in `mounts` and mounted at its `mountPath` (default `/app`), and its config
 * fills the rest of the spec (`cmd` appended to `entrypoint`; see imageContainerSpec). A spec
 * without `image` reaches `engine` unchanged.
 */
export function imageContainerEngine(
  engine: ContainerEngine,
  opts: ImageEngineOptions,
): ContainerEngine {
  return {
    get running() {
      return engine.running;
    },
    // what the engine underneath mounts (FilesApi volumes) and intercepts, this one does too
    ...(engine.volumes && { volumes: true }),
    close: () => engine.close(),
    checkIntercept: async (rule) => engine.checkIntercept?.(rule),
    async start(spec: ContainerSpec): Promise<ContainerHandle> {
      const { image: commit, ...rest } = spec;
      if (commit === undefined) return engine.start(spec);
      if (!COMMIT_ID.test(commit))
        throw new Error(`image ${JSON.stringify(commit)}: an image is mounted by its commit id`);
      const image = await opts.images(commit);
      const id = opts.mounts.add(image.files, { readOnly: true });
      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        opts.mounts.remove(id);
        await image.close?.();
      };
      let handle: ContainerHandle;
      try {
        handle = await engine.start(imageContainerSpec(image.config, id, rest));
      } catch (e) {
        await release().catch(() => {});
        throw e;
      }
      void handle
        .monitor()
        .catch(() => {})
        .then(release)
        .catch(() => {});
      return handle;
    },
  };
}
