// The exported image in native OCI tools (statewalker/statewalker-root#817): the layout loads in
// skopeo, the image runs under Docker with the manifest's entrypoint (whiteouts applied by
// Docker, not by us), and pushOciImage pushes it to a real registry over `fetch`, where crane
// validates it and Docker pulls and runs it.
//
// The tools are the oracles, so nothing here is faked: without skopeo, Docker or a registry
// (OCI_REGISTRY, e.g. http://localhost:5000) the tests that need them are skipped, unless
// OCI_TOOLS_REQUIRED=1 (CI's `containers-images` job), where a missing tool fails the run.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeFilesApi } from "@statewalker/vcs-utils-node/files";
import type { FilesApi } from "@statewalker/webrun-files";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exportImageOci, type OciExport, pushOciImage } from "../src/oci/index.ts";
import { type GitImage, gitImage } from "./fixtures/oci-images.ts";

const required = process.env.OCI_TOOLS_REQUIRED === "1";
const has = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
const docker = has("docker", ["info"]);
const skopeo = has("skopeo", ["--version"]);
const crane = has("crane", ["version"]);
const registry = process.env.OCI_REGISTRY;
const BUSYBOX = "busybox:1.37.0-musl"; // statically linked: runs in an image with no other files

if (required) {
  const missing = [
    !docker && "docker (a running daemon)",
    !skopeo && "skopeo",
    !crane && "crane",
    !registry && "OCI_REGISTRY",
  ].filter(Boolean);
  if (missing.length) throw new Error(`OCI_TOOLS_REQUIRED=1, but missing: ${missing.join(", ")}`);
}

const run = (cmd: string, args: string[]) =>
  execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 << 20 }).trim();

/** What the image's command prints: the top layer's file, then the listings Docker composed. */
// (applets called through busybox itself: the image has no /bin with their links)
const SCRIPT =
  "B=/app/bin/busybox; $B cat /app/hello.txt; echo --; $B ls -A /app; echo --; $B ls -A /app/cache; echo --; echo $MODE";
const EXPECTED = [
  "hello from the top layer",
  "--",
  // removed.txt is whited out; no marker shows
  ["bin", "cache", "deep", "empty.txt", "hello.txt", "link-to-hello", "ünïcödé.txt"].join("\n"),
  "--",
  // the opaque directory hides the base layer's a.txt and b/
  "new.txt",
  "--",
  "image",
].join("\n");

let image: GitImage | undefined;
let layout: string;
let exported: OciExport;
const dirs: string[] = [];

beforeAll(async () => {
  if (!docker) return;
  // a static busybox, taken from Docker Hub's image, is the image's only program
  run("docker", ["pull", "-q", BUSYBOX]);
  const busybox = execFileSync(
    "docker",
    ["run", "--rm", "--entrypoint", "cat", BUSYBOX, "/bin/busybox"],
    {
      maxBuffer: 64 << 20,
    },
  );
  image = await gitImage(
    { "bin/busybox": { exec: busybox } },
    {
      entrypoint: ["/app/bin/busybox", "sh", "-c"],
      cmd: [SCRIPT],
      env: { MODE: "image" },
      workdir: "/app",
    },
  );
  layout = mkdtempSync(join(tmpdir(), "cellb-oci-tools-"));
  dirs.push(layout);
  exported = await exportImageOci(
    image.history,
    image.commit,
    createNodeFilesApi({ rootDir: layout }) as unknown as FilesApi,
    { ref: "1.0" },
  );
}, 300_000);
afterAll(() => {
  image?.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe.skipIf(!docker || !skopeo)("the layout in skopeo and Docker", () => {
  it("loads in skopeo (oci: → docker-archive:) and runs under Docker with the manifest's entrypoint", () => {
    const archive = join(layout, "..", `${layout.split("/").pop()}.tar`);
    dirs.push(archive);
    run("skopeo", ["copy", `oci:${layout}:1.0`, `docker-archive:${archive}:cellb-oci-test:1.0`]);
    run("docker", ["load", "-i", archive]);
    const inspected = JSON.parse(run("docker", ["image", "inspect", "cellb-oci-test:1.0"]))[0];
    expect(inspected.Config.Entrypoint).toEqual(["/app/bin/busybox", "sh", "-c"]);
    expect(inspected.RootFS.Layers).toEqual(exported.diffIds);
    expect(run("docker", ["run", "--rm", "cellb-oci-test:1.0"])).toBe(EXPECTED);
  });
});

describe.skipIf(!registry || !docker || !crane)("pushing to a registry over fetch", () => {
  it("pushes the image; crane validates it, Docker pulls and runs it; a second push skips every blob", async () => {
    const host = new URL(registry as string).host;
    const files = createNodeFilesApi({ rootDir: layout }) as unknown as FilesApi;
    // small chunks: the upload goes through several PATCH requests
    const first = await pushOciImage(files, {
      registry: registry as string,
      repository: "cellb/oci-test",
      ref: "1.0",
      chunkSize: 64 * 1024,
    });
    expect(first.digest).toBe(exported.manifest.digest);
    expect(first.uploaded.sort()).toEqual(
      [exported.config.digest, ...exported.layers.map((l) => l.digest)].sort(),
    );
    const ref = `${host}/cellb/oci-test:1.0`;
    // crane downloads every blob and checks its digest, size and diff_id
    run("crane", ["validate", "--insecure", "--remote", ref]);
    expect(run("crane", ["digest", "--insecure", ref])).toBe(exported.manifest.digest);
    run("docker", ["pull", "-q", ref]);
    expect(run("docker", ["run", "--rm", ref])).toBe(EXPECTED);
    const second = await pushOciImage(files, {
      registry: registry as string,
      repository: "cellb/oci-test",
      ref: "1.0",
    });
    expect(second.uploaded).toEqual([]);
    expect(second.skipped).toHaveLength(exported.layers.length + 1);
  });
});
