import { type ChildProcess, spawn } from "node:child_process";
import { cpSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { bundleProjectForBrowser } from "../conformance/browser-bundle.ts";
import { freePorts } from "../test/free-port.ts";

// The real workerd (cluster mode, the pinned `workerd` devDependency) and cellb IN CHROMIUM
// (SQLite WASM on OPFS) share one S3 bucket in workerd's format (a local RustFS, reached from the
// page through the dev server's /s3 proxy): an object moves workerd → browser → workerd through
// workerd's ownership records, snapshots and batches (statewalker/cellb.dev#269). Needs RustFS:
// playwright.config.ts provides it (RUSTFS_ENDPOINT) and the run's bucket (TEST_BUCKET) with
// WORKERD_INTEROP=1 or CELLD_BIN. Skipped otherwise.
const ENDPOINT = process.env.RUSTFS_ENDPOINT ?? "";
const BUCKET = process.env.TEST_BUCKET ?? "";
const KEYS = { accessKeyId: "rustfsadmin", secretAccessKey: "rustfssecret" };
// Under Playwright's loader the default import arrives as the CommonJS module object.
const workerdBinary: string = createRequire(import.meta.url)("workerd").default;
const counter = resolve(import.meta.dirname, "../conformance/celld-examples/counter");

async function workerd(dir: string, prefix: string, key: string) {
  const [http, cluster] = await freePorts(2);
  const p: ChildProcess = spawn(
    workerdBinary,
    [
      "serve",
      "--experimental",
      join(dir, "wrangler.jsonc"),
      "-s",
      `http=127.0.0.1:${http}`,
      "--cluster-addr",
      `127.0.0.1:${cluster}`,
      "--data-dir",
      mkdtempSync(join(tmpdir(), "wd-browser-")),
    ],
    {
      cwd: dir,
      env: {
        ...process.env,
        WORKERD_ESBUILD: createRequire(import.meta.url).resolve("esbuild/bin/esbuild"),
        WORKERD_CLUSTER_KEY: key,
        WORKERD_CLUSTER_BUCKET: `s3://${BUCKET}/${prefix}`,
        AWS_ENDPOINT_URL: ENDPOINT,
        AWS_REGION: "us-east-1",
        AWS_ACCESS_KEY_ID: KEYS.accessKeyId,
        AWS_SECRET_ACCESS_KEY: KEYS.secretAccessKey,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let log = "";
  p.stdout?.on("data", (d) => (log += d));
  p.stderr?.on("data", (d) => (log += d));
  for (let i = 0; i < 150; i++) {
    if (
      await fetch(`http://127.0.0.1:${cluster}/ready`).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    if (p.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (p.exitCode !== null) throw new Error(`workerd did not start:\n${log.slice(-1500)}`);
  return {
    get: async (path: string) => (await fetch(`http://127.0.0.1:${http}${path}`)).text(),
    stop: () =>
      new Promise<void>((r) => {
        if (p.exitCode !== null || p.signalCode !== null) return r();
        p.once("exit", () => r());
        p.kill("SIGTERM");
      }),
  };
}

test.describe("workerd cluster node ⇄ cellb in Chromium on one S3 bucket, workerd's format", () => {
  test.beforeEach(async () => {
    const up =
      BUCKET &&
      (await fetch(`${ENDPOINT}/health`).then(
        (r) => r.ok,
        () => false,
      ));
    test.skip(!up, "needs RustFS (WORKERD_INTEROP=1)");
  });

  test("Counter: workerd → browser → workerd", async ({ page }) => {
    test.setTimeout(150_000);
    const dir = join(mkdtempSync(join(tmpdir(), "wd-bucket-browser-")), "counter");
    cpSync(counter, dir, { recursive: true });
    const prefix = `w${Date.now().toString(36)}`;
    const key = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    const n = (t: string) => {
      try {
        return JSON.parse(t).n;
      } catch {
        throw new Error(`not JSON: ${t}`);
      }
    };

    let w = await workerd(dir, prefix, key);
    expect(n(await w.get("/increment?name=x"))).toBe(1);
    expect(n(await w.get("/increment?name=x"))).toBe(2);
    await w.stop(); // a clean stop releases the object

    const project = await bundleProjectForBrowser("counter");
    await page.goto("/projects/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const r = await page.evaluate((job) => (window as any).__runProject(job), {
      project,
      scenario: "counter",
      paths: ["/increment?name=x", "/increment?name=x"],
      bucket: {
        endpoint: `${new URL(page.url()).origin}/s3`,
        signAs: ENDPOINT,
        bucket: BUCKET,
        prefix,
        ...KEYS,
        node: Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join(""),
        format: "workerd",
      },
    });
    expect(r.ok, r.error).toBe(true);
    expect((r.answers as string[]).map(n)).toEqual([3, 4]);

    w = await workerd(dir, prefix, key);
    try {
      expect(n(await w.get("/increment?name=x"))).toBe(5);
    } finally {
      await w.stop();
    }
  });
});
