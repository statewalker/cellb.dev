// Images from a git repository on this thread (vcs-images): an image commit is checked
// (`readImage`: its parents are the manifest's layers, each layer's tree as recorded) and its
// layers composed into one read-only FilesApi with OCI's whiteout rules (`composeImage`).
import { type ComposeImageOptions, composeImage, type ImageHistory } from "@statewalker/vcs-images";
import type { FilesApi } from "@statewalker/webrun-files";
import type { ImageSource } from "./image-engine.ts";

/** The images of `history` (a vcs-core History: the deployment's store, a workspace's). */
export function gitImages(history: ImageHistory, opts: ComposeImageOptions = {}): ImageSource {
  return async (commit) => {
    const files = await composeImage(history, commit, opts);
    // vcs-utils' FilesApi: webrun-files' contract, with FileInfo as one interface
    return { files: files as unknown as FilesApi, config: files.image.manifest.config };
  };
}
