// A two-layer image in a real git repository on disk, for the OCI export tests, with what makes a
// tar hard: an executable, a symbolic link, a path longer than 100 bytes, a non-ASCII name, an
// empty file, and OCI whiteouts (a file and an opaque directory). The layers and the image are
// written by vcs-images through vcs-store-files, so native git (the tests' oracle) reads exactly
// what cellb exports.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ImageConfig, writeImage, writeLayer } from "@statewalker/vcs-images";
import { createGitFilesBackend } from "@statewalker/vcs-store-files";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";

export const LONG_PATH = `deep/${"d".repeat(60)}/${"e".repeat(60)}/file.txt`;
/** The first layer's committer time; the second layer and the image are a minute later. */
export const TIME = 1_700_000_000;

type LayerFile = string | Uint8Array | { link: string } | { exec: string | Uint8Array };

export interface GitImage {
  /** The repository (.git inside) */
  dir: string;
  history: Awaited<ReturnType<typeof createGitFilesBackend>>["history"];
  /** The image commit */
  commit: string;
  /** Its layers, bottom-up */
  layers: { commit: string; tree: string; time: number }[];
  git(...args: string[]): string;
  close(): void;
}

export const OCI_CONFIG: ImageConfig = {
  entrypoint: ["/app/bin/run"],
  cmd: ["--greeting", "hi"],
  env: { MODE: "image", EMPTY: "" },
  workdir: "/app",
};

function writeFiles(dir: string, files: Record<string, LayerFile>) {
  mkdirSync(dir, { recursive: true });
  for (const [path, value] of Object.entries(files)) {
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    if (typeof value === "object" && "link" in value) symlinkSync(value.link, file);
    else if (typeof value === "object" && "exec" in value) {
      writeFileSync(file, value.exec);
      chmodSync(file, 0o755);
    } else writeFileSync(file, value);
  }
}

/** The test image: two layers and a config, in a new repository on disk. */
export async function gitImage(
  extra: Record<string, LayerFile> = {},
  config: ImageConfig = OCI_CONFIG,
): Promise<GitImage> {
  const root = mkdtempSync(join(tmpdir(), "cellb-oci-git-"));
  const dir = join(root, "repo");
  mkdirSync(dir);
  const backend = await createGitFilesBackend({
    files: createNodeFilesApi({ rootDir: dir }) as never,
    gitDir: ".git",
    create: true,
  });
  const history = backend.history;
  const person = (timestamp: number) => ({
    name: "Builder",
    email: "builder@example.com",
    timestamp,
    tzOffset: "+0000",
  });
  const contents: Record<string, LayerFile>[] = [
    {
      "hello.txt": "hello from the base layer\n",
      "removed.txt": "whited out above\n",
      "cache/a.txt": "a\n",
      "cache/b/c.txt": "c\n",
      "bin/run": { exec: "#!/bin/sh\necho run\n" },
      "link-to-hello": { link: "hello.txt" },
      "empty.txt": "",
      "ünïcödé.txt": "names in UTF-8\n",
      [LONG_PATH]: "long\n",
      ...extra,
    },
    {
      "hello.txt": "hello from the top layer\n",
      ".wh.removed.txt": "",
      "cache/.wh..wh..opq": "",
      "cache/new.txt": "new\n",
    },
  ];
  const layers: GitImage["layers"] = [];
  for (const [i, files] of contents.entries()) {
    const layerDir = join(root, `layer${i}`);
    writeFiles(layerDir, files);
    const time = TIME + 60 * i;
    const layer = await writeLayer(history, {
      files: createNodeFilesApi({ rootDir: layerDir }) as never,
      subject: `layer ${i}`,
      inputsRecord: `command oci-test ${i}`,
      author: person(time),
    });
    layers.push({ commit: layer.commit, tree: layer.tree, time });
  }
  const image = await writeImage(history, {
    name: "oci-test",
    tag: "1.0",
    layers: layers.map((l) => l.commit),
    config,
    author: person(TIME + 60),
  });
  return {
    dir,
    history,
    commit: image.commit,
    layers,
    git: (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trimEnd(),
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}
