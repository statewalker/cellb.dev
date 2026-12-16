// Images served from another thread or process over a MessagePort (ADR app-images-as-git-layers,
// section 7, "Two protocols, two boundaries"). The shared-memory bridge (files/bridge.ts) answers
// a blocked guest through a SharedArrayBuffer, so it works only between threads of one process:
// its host side stays in the guest's process (HostMounts), and reaches an image whose FilesApi
// lives elsewhere through this asynchronous protocol, webrun-files-rpc's FilesApi calls carried
// by webrun-rpc's methods. Every message is a plain value, so the port may be a MessageChannel's,
// a worker's, or one carried over a socket (messagePortOverBytes). Only reads cross: the image is
// read-only, and the serving side refuses every write with EROFS.
import type { FilesApi } from "@statewalker/webrun-files";
import {
  type FilesRpc,
  type FilesRpcServer,
  newFilesRpcClient,
  newFilesRpcServer,
} from "@statewalker/webrun-files-rpc";
import { type MessageTarget, methodsClient, serveMethods } from "@statewalker/webrun-rpc";
import type { ImageSource, OpenedImage } from "./image-engine.ts";
import type { ImageConfig } from "./image-spec.ts";

const CHANNEL = "cellb-images";

/** The FilesRpc calls a read-only image answers. */
const READS = ["stats", "exists", "list", "openRead", "readChunk", "closeRead"] as const;
type ReadMethod = (typeof READS)[number];
const WRITES = [
  "mkdir",
  "remove",
  "move",
  "copy",
  "openWrite",
  "writeChunk",
  "closeWrite",
  "abortWrite",
] as const;

/** The protocol between remoteImages() and serveImages(). */
export interface ImagesRpc {
  /** Opens an image by commit id: a handle for its files, and its config */
  open(commit: string): Promise<{ handle: string; config: ImageConfig }>;
  /** One read of an open image's files (a FilesRpc call) */
  files(handle: string, method: string, args: unknown[]): Promise<unknown>;
  /** Releases an open image */
  close(handle: string): Promise<void>;
}
const METHODS = ["open", "files", "close"] as const satisfies (keyof ImagesRpc)[];

const failure = (code: string, message: string) => Object.assign(new Error(message), { code });

/**
 * Serves `images` on `port` (on the side that holds the git objects). Returns the teardown,
 * which also releases every image still open.
 */
export function serveImages(port: MessageTarget, images: ImageSource): () => void {
  const open = new Map<string, { image: OpenedImage; server: FilesRpcServer }>();
  const release = async (handle: string) => {
    const entry = open.get(handle);
    if (!entry) return;
    open.delete(handle);
    entry.server.close();
    await entry.image.close?.();
  };
  const impl: ImagesRpc = {
    async open(commit) {
      const image = await images(commit);
      const handle = crypto.randomUUID();
      open.set(handle, { image, server: newFilesRpcServer({ fs: image.files }) });
      return { handle, config: image.config };
    },
    async files(handle, method, args) {
      if (!(READS as readonly string[]).includes(method))
        throw failure("EROFS", `${method}: the image is read-only`);
      const entry = open.get(handle);
      if (!entry) throw failure("ENOENT", `no open image ${handle}`);
      const fn = entry.server[method as ReadMethod] as (...a: unknown[]) => Promise<unknown>;
      return fn.apply(entry.server, args);
    },
    close: release,
  };
  const stop = serveMethods(port, impl, { channelName: CHANNEL, methods: [...METHODS] });
  return () => {
    stop();
    for (const handle of [...open.keys()]) void release(handle).catch(() => {});
  };
}

/** Options of {@link remoteImages}. */
export interface RemoteImagesOptions {
  /** Longest one call may take, in ms (default: webrun-rpc's 30 s) */
  timeout?: number;
}

/**
 * The images `serveImages` serves on the other end of `port`, as an ImageSource for
 * imageContainerEngine: each image's files are a FilesApi whose reads cross the port.
 */
export function remoteImages(port: MessageTarget, opts: RemoteImagesOptions = {}): ImageSource {
  const api = methodsClient<ImagesRpc>(port, {
    channelName: CHANNEL,
    methods: [...METHODS],
    ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
  });
  return async (commit) => {
    const { handle, config } = await api.open(commit);
    const rpc: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    for (const method of READS)
      rpc[method] = async (...args) => {
        const value = await api.files(handle, method, args);
        // a byte transport (MessagePack) carries `undefined` as null: "no such file"
        return value === null ? undefined : value;
      };
    for (const method of WRITES)
      rpc[method] = async () => {
        throw failure("EROFS", `${method}: the image is read-only`);
      };
    const files = newFilesRpcClient({ rpc: rpc as unknown as FilesRpc }) as unknown as FilesApi;
    return { files, config, close: () => api.close(handle) };
  };
}
