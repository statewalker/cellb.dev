import { type ChildProcess, spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import workerdBinary from "workerd";
import { browserClusterNode, clusterCache, s3ObjectStore, workerdBucket } from "../src/index.js";
import {
  attachClusterBridge,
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
// without stopping workerd. WORKERD_BIN runs another release's binary instead (to tell a
// regression of a new release from one of CellB's).
// (Under Playwright's loader the default import arrives as the CommonJS module object.)
const WORKERD: string =
  process.env.WORKERD_BIN ||
  (typeof workerdBinary === "string"
    ? workerdBinary
    : (workerdBinary as unknown as { default: string }).default);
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
/** A copy of a conformance project for workerd (`wrangler.json`, no comments). */
export function conformanceProject(name: string): string {
  const from = join(import.meta.dirname, "../conformance/projects", name);
  const dir = mkdtempSync(join(tmpdir(), `${name}-`));
  cpSync(from, dir, { recursive: true });
  const jsonc = readFileSync(join(dir, "wrangler.jsonc"), "utf8");
  const json = jsonc.replace(/^\s*\/\/.*$/gm, "");
  writeFileSync(join(dir, "wrangler.json"), json);
  // workerd's own copy says which runtime it is (RUNTIME): CellB gives Worker code workerd's
  // navigator, so a project cannot tell the two apart by itself (cluster-calls reports it).
  const config = JSON.parse(json);
  config.vars = { ...config.vars, RUNTIME: "workerd" };
  writeFileSync(join(dir, "wrangler.workerd.json"), `${JSON.stringify(config, null, 2)}\n`);
  rmSync(join(dir, "wrangler.jsonc"));
  return dir;
}

/** An HTTP server with the cluster relay at `/cluster` (what a page's server offers). */
export async function relayServer() {
  const server = createServer((_q, r) => r.writeHead(404).end());
  const bridge = attachClusterBridge(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}/cluster`,
    close: () =>
      new Promise<void>((r) => {
        bridge.close();
        server.close(() => r());
      }),
  };
}

export async function workerd(dir: string, prefix: string, key: string) {
  // Suites start workerd instances in parallel: a port picked free can be taken by another one
  // before this one binds it, so a start that fails is tried again on fresh ports.
  let last = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const started = await startWorkerd(dir, prefix, key);
    if (started.node) return started.node;
    last = started.log;
  }
  throw new Error(`workerd did not start:\n${last.slice(-2000)}`);
}

async function startWorkerd(dir: string, prefix: string, key: string) {
  const [http, cluster] = await freePorts(2);
  const p: ChildProcess = spawn(
    WORKERD,
    [
      "serve",
      "--experimental",
      existsSync(join(dir, "wrangler.workerd.json"))
        ? join(dir, "wrangler.workerd.json")
        : join(dir, "wrangler.json"),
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
  // Ready once THIS process says it listens and its cluster port answers (another instance on
  // a port it lost would answer the port alone).
  for (let i = 0; i < 150; i++) {
    if (p.exitCode !== null || p.signalCode !== null) break;
    if (log.includes("Listening")) {
      const ok = await fetch(`http://127.0.0.1:${cluster}/ready`).then(
        (r) => r.ok,
        () => false,
      );
      if (ok) break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (p.exitCode !== null || p.signalCode !== null || !log.includes("Listening")) {
    p.kill("SIGKILL");
    return { log, node: undefined };
  }
  const base = `http://127.0.0.1:${http}`;
  const node = {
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
  return { log, node };
}

export async function cellb(
  dir: string,
  prefix: string,
  leaseTtlMs = 20_000,
  wakePollMs = 30_000,
  clusterKey?: string,
  o: {
    /** The script name the namespaces derive from (the project's `name`). */
    scriptName?: string;
    /** Reach and serve peers through this relay (a socketless node's way), not over TCP. */
    relay?: string;
  } = {},
) {
  const scriptName = o.scriptName ?? "p11o";
  const store = s3ObjectStore({
    endpoint: ENDPOINT,
    bucket: BUCKET,
    prefix,
    region: "us-east-1",
    ...KEYS,
  });
  const bucket = workerdBucket(store, { scriptName, leaseTtlMs });
  const relayed =
    clusterKey && o.relay
      ? browserClusterNode(bucket, { key: clusterKey, scriptName, bridge: o.relay })
      : undefined;
  const peers = clusterKey
    ? (relayed?.peers ?? workerdPeers(bucket, { key: clusterKey, scriptName }))
    : undefined;
  // In a live cluster, the cluster's one Cache API cache, as a fleet node has it.
  const cache = peers && clusterCache(bucket, peers, { scriptName, leaseTtlMs });
  const { runtime } = await loadNodeProject(dir, {
    openSql: nodeSqliteOpener(mkdtempSync(join(tmpdir(), "p11o-cb-")), { pageCapture: true }),
    files: new MemFilesApi(),
    storage: bucket,
    wakePollMs,
    // In a live cluster with workerd: reach workerd's objects, and serve ours to it.
    peers,
    ...(cache && { sharedServices: { cache: cache.service } }),
  });
  const services = cache?.services;
  const port = !clusterKey
    ? undefined
    : relayed
      ? await relayed.serve(runtime, { services })
      : await startWorkerdClusterPort(runtime, bucket, { key: clusterKey, scriptName, services });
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
      await cache?.leave();
      await runtime.close();
      cache?.close();
      await port?.close();
      peers?.close();
      await relayed?.close();
      await bucket.close();
    },
    /**
     * A crash: the node stops (no renewal, no node record) and releases nothing, so its objects
     * stay claimed by a node that is no longer live.
     */
    crash: async () => {
      cache?.close();
      await bucket.flush();
      await bucket.close();
    },
  };
}

export const clusterKey = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
