// Shared by the project workers: builds a cellb runtime for a project in a
// Dedicated Worker (SQLite on OPFS, OPFS FilesApi), runs its scenario, captures user logs.
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import {
  formatLog,
  normalizeLogs,
  runScenario,
  scenarios,
  type Target,
  withContentLength,
} from "../../../conformance/scenarios.js";
import { type BrowserProjectOptions, browserProjectRuntime } from "../../../src/browser.js";
import { createWebSocketClass, type WranglerConfig } from "../../../src/index.js";

/** Captures the realm's console as celld prints user logs (call before running user code). */
export function captureLogs(): string[] {
  const logs: string[] = [];
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    const real = console[m].bind(console);
    console[m] = (...args: unknown[]) => {
      logs.push(formatLog(args));
      real(...args);
    };
  }
  return logs;
}

let held: Awaited<ReturnType<typeof browserProjectRuntime>> | undefined;
/** The runtime a `hold` run left running: a request to it, or its stop. */
export async function heldRequest(path: string | null): Promise<string> {
  if (!held) throw new Error("no node is running");
  if (path === null) {
    await held.close();
    held = undefined;
    return "stopped";
  }
  const r = await held.runtime.fetch(new Request(`http://browser${path}`));
  return `${r.status} ${await r.text()}`;
}

/**
 * Closed-loop load on the held runtime, inside its worker (runtimes bench): `clients` loops, each
 * sending the next of `paths` (round robin) as soon as the last answered, for `durationMs`.
 * Answers each request's latency (ms) and the number of failures.
 */
export async function heldBench(o: {
  paths: string[];
  clients: number;
  durationMs: number;
}): Promise<{ latencies: number[]; errors: number; elapsedMs: number }> {
  if (!held) throw new Error("no node is running");
  const runtime = held.runtime;
  const latencies: number[] = [];
  let errors = 0;
  let next = 0;
  const t0 = performance.now();
  const end = t0 + o.durationMs;
  await Promise.all(
    Array.from({ length: o.clients }, async () => {
      while (performance.now() < end) {
        const path = o.paths[next++ % o.paths.length];
        const t = performance.now();
        try {
          const r = await runtime.fetch(new Request(`http://browser${path}`));
          await r.arrayBuffer();
          if (!r.ok) errors++;
          else latencies.push(performance.now() - t);
        } catch {
          errors++;
        }
      }
    }),
  );
  return { latencies, errors, elapsedMs: performance.now() - t0 };
}

export async function runProject(job: {
  name: string;
  scenario: string;
  config: WranglerConfig;
  code: BrowserProjectOptions["code"];
  isolateScript?: URL;
  assets: [string, string, string?][];
  wsServer?: string;
  logs: string[];
  /**
   * The storage format: by default a scenario's recordings' (workerd's for workerd serve's,
   * celld's for celld's), else the pool's data's, else workerd's.
   */
  format?: "celld" | "workerd";
  /**
   * A celld fleet bucket (browser-host.ts): on S3 shared with celld nodes (`endpoint` …), or in
   * this origin's OPFS (`opfs`: a directory name).
   */
  bucket?:
    | {
        endpoint: string;
        signAs: string;
        bucket: string;
        prefix: string;
        accessKeyId: string;
        secretAccessKey: string;
        node: string;
        format?: "celld" | "workerd";
        /** With workerd's format: a live node of the cluster, through the page's relay. */
        cluster?: { key: string; bridge: string };
      }
    | { opfs: string; node: string; format?: "celld" | "workerd" }
    | { idb: string; node: string; format?: "celld" | "workerd" };
  /** Fetch these paths and answer their texts (with `bucket`: retrying while another node still owns the cell). */
  paths?: string[];
  /** The OPFS SQLite pool (default: a fresh one per run); a node's own pool persists across runs. */
  pool?: string;
  /** Keep the runtime running after `paths` (a live cluster node): `held()` reaches it. */
  hold?: boolean;
}) {
  const vec = job.config.compatibility_flags?.includes("sqlite_vec");
  // sqlite_vec needs a SQLite WASM build with sqlite-vec compiled in (no Emscripten options).
  const sqlite3 = vec
    ? await ((await import("sqlite-vec-wasm-demo")).default as any)()
    : await (sqlite3InitModule as any)({ print() {}, printErr() {} });
  const run = `${job.name}-${Date.now().toString(36)}`;
  const assetFiles = new Map(
    job.assets.map(([p, b64, mtime]) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      return [p, mtime === undefined ? bytes : { bytes, modified: BigInt(mtime) }] as const;
    }),
  );
  const b = job.bucket;
  // What the host prints about the project's config at each start (workerd serve's stderr).
  let hostLog: string[] = [];
  // Started again by a scenario's `restart` step: on the same OPFS pool and files.
  const start = () => {
    hostLog = [];
    return browserProjectRuntime({
      log: (message: string) => hostLog.push(...message.split("\n")),
      config: job.config,
      code: job.code,
      isolateScript: job.isolateScript,
      sqlite3,
      pool: job.pool ?? `cells-${run}`,
      filesDir: `files-${run}`,
      assetFiles,
      // A scenario runs the ids and tables of the recordings that judge it: workerd serve's as P73
      // runs them, celld's as P09 does (the ids differ by format). Another job takes the default:
      // the format of the pool's data, else workerd's.
      format:
        job.format ??
        (scenarios[job.scenario]
          ? scenarios[job.scenario].judge === "workerd-serve"
            ? "workerd"
            : "celld"
          : undefined),
      bucket: !b
        ? undefined
        : "idb" in b
          ? { idb: b.idb, node: b.node, leaseTtlMs: 3_000, format: b.format }
          : "opfs" in b
            ? { opfs: b.opfs, node: b.node, leaseTtlMs: 3_000, format: b.format }
            : {
                s3: {
                  endpoint: b.endpoint,
                  signAs: b.signAs,
                  bucket: b.bucket,
                  prefix: b.prefix,
                  accessKeyId: b.accessKeyId,
                  secretAccessKey: b.secretAccessKey,
                },
                node: b.node,
                leaseTtlMs: 3_000,
                format: b.format,
                cluster: b.cluster,
              },
    });
  };
  let host = await start();
  const { runtime, unsupported } = host;
  if (job.paths) {
    const answers: string[] = [];
    for (const path of job.paths) {
      let text = "";
      for (let i = 0; i < 60; i++) {
        text = await (await runtime.fetch(new Request(`http://browser${path}`))).text();
        if (!text.includes("owned by another")) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      answers.push(text);
    }
    if (job.hold) {
      held = host;
      return { answers };
    }
    await host.close();
    return { answers };
  }
  let WS = createWebSocketClass((url, p) => host.runtime.connectWebSocket(url, p));
  const target: Target = {
    origin: "http://127.0.0.1:18701",
    wsServer: job.wsServer,
    hostLog: () => hostLog,
    fetch: async (req) => withContentLength(req, await host.runtime.fetch(req)),
    restart: async () => {
      await host.close();
      host = await start();
      WS = createWebSocketClass((url, p) => host.runtime.connectWebSocket(url, p));
    },
    websocket: (url) =>
      new Promise((resolve, reject) => {
        const ws = new WS(url);
        const queue: unknown[] = [];
        const waiters: ((v: unknown) => void)[] = [];
        ws.onmessage = (ev: MessageEvent) =>
          waiters.length ? waiters.shift()!(ev.data) : queue.push(ev.data);
        ws.onerror = () => reject(new Error("websocket error"));
        ws.onopen = () =>
          resolve({
            send: (m: string) => ws.send(m),
            next: () =>
              queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r)),
            close: () => ws.close(),
          });
      }),
  };
  const scenario = scenarios[job.scenario];
  job.logs.length = 0;
  const transcript = await runScenario(target, scenario);
  let logs: string[] | undefined;
  if (scenario.logs) {
    await new Promise((r) => setTimeout(r, scenario.settleMs ?? 1500));
    logs = normalizeLogs(job.logs, scenario);
  }
  return { transcript, logs, unsupported };
}
