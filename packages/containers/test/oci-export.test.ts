// The OCI export (statewalker/statewalker-root#817): an image layout on a FilesApi whose layer
// tars list exactly the entries of native `git ls-tree -r` of each layer's tree (whiteouts
// included), checked with native git, GNU tar, gzip and sha256sum; and the same digests from
// two exports of one image.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import type { FilesApi } from "@statewalker/webrun-files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ANNOTATION_REF_NAME,
  exportImageOci,
  exportOciImage,
  MEDIA_TYPE_LAYER_GZIP,
  MEDIA_TYPE_MANIFEST,
  type OciExport,
} from "../src/oci/index.ts";
import { type GitImage, gitImage, LONG_PATH, OCI_CONFIG, TIME } from "./fixtures/oci-images.ts";

const run = (cmd: string, args: string[], cwd?: string) =>
  execFileSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 << 20 });

let image: GitImage;
const dirs: string[] = [];
const layoutDir = () => {
  const d = mkdtempSync(join(tmpdir(), "cellb-oci-layout-"));
  dirs.push(d);
  return d;
};
const layoutFiles = (dir: string) => createNodeFilesApi({ rootDir: dir }) as unknown as FilesApi;
const blob = (dir: string, digest: string) => join(dir, "blobs", "sha256", digest.slice(7));

let dir: string;
let result: OciExport;
beforeAll(async () => {
  image = await gitImage();
  dir = layoutDir();
  result = await exportImageOci(image.history, image.commit, layoutFiles(dir), { ref: "1.0" });
});
afterAll(() => {
  image?.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** `git ls-tree -r -z` of a tree: [mode, type, id, path] per entry. */
function lsTree(tree: string) {
  return image
    .git("ls-tree", "-r", "-z", tree)
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [meta, path] = line.split("\t");
      const [mode, type, id] = meta.split(" ");
      return { mode, type, id, path };
    });
}

/** GNU tar's verbose listing of a gzip tar: [type and permissions, name] per entry. */
function tarList(file: string) {
  return run("tar", [
    "--list",
    "--verbose",
    "--numeric-owner",
    "--quoting-style=literal",
    "-zf",
    file,
  ])
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const m = /^(\S+) (\d+)\/(\d+)\s+\d+ \S+ \S+ (.*)$/.exec(line);
      if (!m) throw new Error(`unexpected tar line: ${line}`);
      const name = m[1].startsWith("l") ? m[4].replace(/ -> .*$/, "") : m[4];
      return { perms: m[1], uid: m[2], gid: m[3], name, line };
    });
}

describe("OCI export", () => {
  it("writes an OCI image layout: oci-layout, index.json with the tag, blobs by digest", () => {
    expect(JSON.parse(readFileSync(join(dir, "oci-layout"), "utf8"))).toEqual({
      imageLayoutVersion: "1.0.0",
    });
    const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
    expect(index.manifests).toEqual([
      { ...result.manifest, annotations: { [ANNOTATION_REF_NAME]: "1.0" } },
    ]);
    expect(result.manifest.mediaType).toBe(MEDIA_TYPE_MANIFEST);
    const manifest = JSON.parse(readFileSync(blob(dir, result.manifest.digest), "utf8"));
    expect(manifest.layers).toEqual(result.layers);
    // the image commit it came from
    expect(manifest.annotations).toEqual({ "org.opencontainers.image.revision": image.commit });
    expect(manifest.layers.map((l: { mediaType: string }) => l.mediaType)).toEqual([
      MEDIA_TYPE_LAYER_GZIP,
      MEDIA_TYPE_LAYER_GZIP,
    ]);
    // every blob is named by the SHA-256 of its bytes, and has the size its descriptor says
    for (const d of [result.manifest, result.config, ...result.layers]) {
      const file = blob(dir, d.digest);
      expect(`sha256:${run("sha256sum", [file]).split(" ")[0]}`).toBe(d.digest);
      expect(readFileSync(file).length).toBe(d.size);
    }
    // no temporary blob is left behind
    expect(
      run("ls", ["-A", join(dir, "blobs", "sha256")])
        .split("\n")
        .filter(Boolean),
    ).toHaveLength(4);
  });

  it("maps the config onto OCI's: Entrypoint, Cmd, Env as K=V, WorkingDir, diff_ids", () => {
    const config = JSON.parse(readFileSync(blob(dir, result.config.digest), "utf8"));
    expect(config).toEqual({
      created: "2023-11-14T22:14:20Z",
      architecture: "amd64",
      os: "linux",
      config: {
        Entrypoint: ["/app/bin/run"],
        Cmd: ["--greeting", "hi"],
        Env: ["MODE=image", "EMPTY="],
        WorkingDir: "/app",
      },
      rootfs: { type: "layers", diff_ids: result.diffIds },
    });
    // diff_ids: the digests of the uncompressed tars
    for (const [i, layer] of result.layers.entries()) {
      const raw = execFileSync("gzip", ["-dc", blob(dir, layer.digest)]);
      const sum = execFileSync("sha256sum", { input: raw, encoding: "utf8" }).split(" ")[0];
      expect(`sha256:${sum}`).toBe(result.diffIds[i]);
    }
  });

  it("each layer tar lists exactly the entries of native `git ls-tree -r` of its tree, under mountPath", () => {
    for (const [i, layer] of image.layers.entries()) {
      // the tree native git finds in the layer commit
      expect(image.git("rev-parse", `${layer.commit}^{tree}`)).toBe(layer.tree);
      const tree = lsTree(layer.tree);
      const tar = tarList(blob(dir, result.layers[i].digest));
      // same entries, same order (tree order), placed under /app as cellb mounts them
      expect(tar.map((e) => e.name)).toEqual(tree.map((e) => `app/${e.path}`));
      for (const [j, e] of tree.entries()) {
        const t = tar[j];
        expect([t.uid, t.gid]).toEqual(["0", "0"]);
        if (e.mode === "120000") expect(t.perms).toBe("lrwxrwxrwx");
        else if (e.mode === "100755") expect(t.perms).toBe("-rwxr-xr-x");
        else expect(t.perms).toBe("-rw-r--r--");
      }
    }
    // whiteouts pass through as the OCI files they are; the hard names survive
    const top = tarList(blob(dir, result.layers[1].digest)).map((e) => e.name);
    expect(top).toContain("app/.wh.removed.txt");
    expect(top).toContain("app/cache/.wh..wh..opq");
    const base = tarList(blob(dir, result.layers[0].digest));
    expect(base.map((e) => e.name)).toContain(`app/${LONG_PATH}`);
    expect(base.map((e) => e.name)).toContain("app/ünïcödé.txt");
    expect(base.find((e) => e.name === "app/link-to-hello")?.line).toMatch(/-> hello\.txt$/);
  });

  it("gives every file its blob's content and the layer commit's time", () => {
    const out = layoutDir();
    run("tar", ["-xzf", blob(dir, result.layers[0].digest), "-C", out]);
    for (const e of lsTree(image.layers[0].tree)) {
      if (e.mode === "120000") continue;
      const content = execFileSync("git", ["cat-file", "blob", e.id], { cwd: image.dir });
      expect(readFileSync(join(out, "app", e.path)).equals(content)).toBe(true);
    }
    const mtime = run("tar", [
      "--list",
      "--verbose",
      "--full-time",
      "-zf",
      blob(dir, result.layers[0].digest),
    ]);
    expect(mtime).toContain("2023-11-14 22:13:20");
  });

  it("is reproducible: two exports of one image give the same digests", async () => {
    const again = layoutDir();
    const second = await exportImageOci(image.history, image.commit, layoutFiles(again), {
      ref: "1.0",
    });
    expect(second).toEqual(result);
    expect(readFileSync(join(again, "index.json"))).toEqual(readFileSync(join(dir, "index.json")));
  });

  it("exports again into the same layout without duplicating it, and keeps other tags", async () => {
    await exportImageOci(image.history, image.commit, layoutFiles(dir), { ref: "1.0" });
    await exportImageOci(image.history, image.commit, layoutFiles(dir), { ref: "latest" });
    const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
    expect(
      index.manifests.map(
        (m: { annotations: Record<string, string> }) => m.annotations[ANNOTATION_REF_NAME],
      ),
    ).toEqual(["1.0", "latest"]);
  });

  it("places the files at the root with mountPath /", async () => {
    const root = layoutDir();
    const r = await exportOciImage(
      image.history,
      { layers: image.layers, config: { ...OCI_CONFIG, mountPath: "/" }, created: TIME },
      layoutFiles(root),
    );
    const names = tarList(blob(root, r.layers[1].digest)).map((e) => e.name);
    expect(names).toEqual(lsTree(image.layers[1].tree).map((e) => e.path));
  });
});
