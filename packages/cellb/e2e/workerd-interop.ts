import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import workerdBinary from "workerd";
import { s3ObjectStore, workerdBucket } from "../src/index.js";
import {
  loadNodeProject,
  nodeSqliteOpener,
  startWorkerdClusterPort,
  workerdPeers,
} from "../src/node.js";
import { freePorts } from "../test/free-port.js";

// Shared by the suites that run the real workerd (cluster mode) and CellB on one RustFS bucket
// in workerd's format (P11o, P11p). They run with the run's bucket: the global setup
// (test/test-bucket.ts) provides RustFS (RUSTFS_ENDPOINT) and the bucket (TEST_BUCKET) for the
// interop run (`pnpm interop`), or with WORKERD_INTEROP=1 alone.
// The binary itself: node_modules/.bin/workerd is a Node wrapper that a signal would stop
// without stopping workerd.
const WORKERD = workerdBinary;
export const ENDPOINT = process.env.RUSTFS_ENDPOINT ?? "";
export const BUCKET = process.env.TEST_BUCKET ?? "";
export const KEYS = { accessKeyId: "rustfsadmin", secretAccessKey: "rustfssecret" };
export const enabled = !!BUCKET;

/**
 * A wrangler project named "p11o" (the script name both runtimes derive the namespaces from).
 * `classes`: the Durable Object classes, each bound under its upper-cased name.
 */
export function project(code: string, classes = ["Counter"]): string {
  const dir = mkdtempSync(join(tmpdir(), "p11o-"));
  writeFileSync(join(dir, "index.js"), code);
  writeFileSync(
    join(dir, "wrangler.json"),
    JSON.stringify({
      name: "p11o",
      main: "index.js",
      compatibility_date: "2026-10-01",
      durable_objects: {
        bindings: classes.map((c) => ({ name: c.toUpperCase(), class_name: c })),
      },
      migrations: [{ tag: "v1", new_sqlite_classes: classes }],
    }),
  );
  return dir;
}

/** A workerd cluster instance on `s3://<run bucket>/<prefix>`. */
export async function workerd(dir: string, prefix: string, key: string) {
  const [http, cluster] = await freePorts(2);
  const p: ChildProcess = spawn(
    WORKERD,
    [
      "serve",
      "--experimental",
      join(dir, "wrangler.json"),
      "-s",
      `http=127.0.0.1:${http}`,
      "--cluster-addr",
      `127.0.0.1:${cluster}`,
      "--data-dir",
      mkdtempSync(join(tmpdir(), "p11o-wd-")),
    ],
    {
      cwd: dir,
      env: {
        ...process.env,
        // workerd bundles wrangler projects with esbuild: the workspace's own.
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
    const ok = await fetch(`http://127.0.0.1:${cluster}/ready`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) break;
    if (p.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (p.exitCode !== null || !log.includes("Listening"))
    throw new Error(`workerd did not start:\n${log.slice(-2000)}`);
  const base = `http://127.0.0.1:${http}`;
  return {
    p,
    base,
    log: () => log,
    get: async (path: string) => {
      const r = await fetch(base + path).catch((e) => {
        throw new Error(`workerd ${path}: ${e.message}\n${log.slice(-2500)}`);
      });
      const text = await r.text();
      if (!r.ok) throw new Error(`workerd ${path}: ${r.status} ${text}\n${log.slice(-1500)}`);
      return text;
    },
    /** SIGKILL: workerd dies holding its objects; its lease runs out (about 20 s). */
    kill: () =>
      new Promise<void>((r) => {
        if (p.exitCode !== null || p.signalCode !== null) return r();
        p.once("exit", () => r());
        p.kill("SIGKILL");
      }),
    /** SIGTERM: workerd drains and hands its objects off (releases them). */
    stop: () =>
      new Promise<void>((r) => {
        if (p.exitCode !== null || p.signalCode !== null) return r();
        p.once("exit", () => r());
        p.kill("SIGTERM");
      }),
  };
}

export async function cellb(
  dir: string,
  prefix: string,
  leaseTtlMs = 20_000,
  wakePollMs = 30_000,
  clusterKey?: string,
) {
  const store = s3ObjectStore({
    endpoint: ENDPOINT,
    bucket: BUCKET,
    prefix,
    region: "us-east-1",
    ...KEYS,
  });
  const bucket = workerdBucket(store, { scriptName: "p11o", leaseTtlMs });
  const peers = clusterKey
    ? workerdPeers(bucket, { key: clusterKey, scriptName: "p11o" })
    : undefined;
  const { runtime } = await loadNodeProject(dir, {
    openSql: nodeSqliteOpener(mkdtempSync(join(tmpdir(), "p11o-cb-")), { pageCapture: true }),
    files: new MemFilesApi(),
    storage: bucket,
    wakePollMs,
    // In a live cluster with workerd: reach workerd's objects, and serve ours to it.
    peers,
  });
  const port = clusterKey
    ? await startWorkerdClusterPort(runtime, bucket, { key: clusterKey, scriptName: "p11o" })
    : undefined;
  return {
    bucket,
    runtime,
    get: async (path: string) => {
      const r = await runtime.fetch(new Request(`http://cellb${path}`));
      const text = await r.text();
      if (!r.ok) throw new Error(`cellb ${path}: ${r.status} ${text}`);
      return text;
    },
    /** A clean stop: final snapshots, objects released, the node record removed. */
    stop: async () => {
      await runtime.close();
      await port?.close();
      peers?.close();
      await bucket.close();
    },
    /**
     * A crash: the node stops (no renewal, no node record) and releases nothing, so its objects
     * stay claimed by a node that is no longer live.
     */
    crash: async () => {
      await bucket.flush();
      await bucket.close();
    },
  };
}

export const clusterKey = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
