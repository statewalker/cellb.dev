import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, expect, test } from "@playwright/test";
import { bundleProjectForBrowser } from "../../conformance/browser-bundle.ts";
import { conformanceProject } from "../../e2e/workerd-interop.ts";
import { freePorts } from "../../test/free-port.ts";

// workerd vs CellB on Node vs CellB in Chromium, under load: the same Worker
// (conformance/projects/bench-load) and the same requests on each, at rising numbers of
// concurrent clients (closed loop). Per runtime, workload and client count: requests/s, latency
// percentiles, errors, the server's CPU (cores busy) and memory (idle, average, peak: RSS, and
// PSS, which splits shared pages among the processes mapping them), from /proc over the server's
// whole process tree, and the load generator's own CPU.
//
//   pnpm build && PW_CHROMIUM=… pnpm exec playwright test --config playwright.probes.config.ts runtimes
//   CLIENTS=1,8,32,128 DURATION_MS=5000 WORKLOADS=hello,write,read,hot,sql RUNTIMES=workerd,node,chromium
//   BENCH_JSON=bench/results/runtimes.json …        also write the results
//
// How each is driven:
// - workerd: `workerd serve` (local SQLite under --data-dir), over loopback HTTP from this process.
// - CellB on Node: bench/runtime-server.mjs (the built package, cells as SQLite files), over
//   loopback HTTP from this process, as workerd.
// - CellB on Node, in process ("node-inproc"): the same server, loaded by loops inside it
//   (`runtime.fetch`, no HTTP), as Chromium is: the comparison with Chromium, and HTTP's share.
// - CellB in Chromium: the runtime in a page's Dedicated Worker (SQLite WASM on OPFS), loaded by
//   loops inside that worker (`runtime.fetch`, no HTTP: a browser serves no sockets). Its CPU and
//   memory are the whole browser's process tree, the load loops included.

const env = process.env;
const CLIENTS = (env.CLIENTS ?? "1,8,32,128").split(",").map(Number);
const DURATION_MS = Number(env.DURATION_MS ?? 5_000);
const WARMUP_MS = Number(env.WARMUP_MS ?? 1_000);
const WORKLOADS = (env.WORKLOADS ?? "hello,write,read,hot,sql").split(",");
const RUNTIMES = (env.RUNTIMES ?? "workerd,node,node-inproc,chromium").split(",");
const OBJECTS = 64;

/** The requests a workload sends, round robin across all clients. */
const paths = (workload: string): string[] =>
  workload === "hello"
    ? ["/hello"]
    : workload === "hot"
      ? ["/inc/hot"]
      : Array.from(
          { length: OBJECTS },
          (_, i) => `/${workload === "write" ? "inc" : workload}/c${i}`,
        );

// ---- process accounting (Linux /proc), over a process and its descendants
const CLK_TCK = 100;
/** Children of every thread of `pid` (Chrome forks its processes from threads other than main). */
const children = (pid: number): number[] => {
  const out: number[] = [];
  let tasks: string[] = [];
  try {
    tasks = readdirSync(`/proc/${pid}/task`);
  } catch {
    return out;
  }
  for (const t of tasks)
    try {
      for (const c of readFileSync(`/proc/${pid}/task/${t}/children`, "utf8").trim().split(/\s+/))
        if (c) out.push(Number(c));
    } catch {
      // the thread ended meanwhile
    }
  return out;
};
const cpuSeconds = (pid: number): number => {
  let total = 0;
  try {
    const f = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
    total = (Number(f[11]) + Number(f[12])) / CLK_TCK; // utime + stime
  } catch {
    return 0;
  }
  for (const c of children(pid)) total += cpuSeconds(c);
  return total;
};
const rssMB = (pid: number): number => {
  let total = 0;
  try {
    const m = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    total = m ? Number(m[1]) / 1024 : 0;
  } catch {
    return 0;
  }
  for (const c of children(pid)) total += rssMB(c);
  return total;
};

/**
 * Proportional set size over the tree (smaps_rollup): each shared page is split among the
 * processes that map it. RSS counts it once per process, which overstates a multi-process browser.
 */
const pssMB = (pid: number): number => {
  let total = 0;
  try {
    const m = /^Pss:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"));
    total = m ? Number(m[1]) / 1024 : 0;
  } catch {
    return 0;
  }
  for (const c of children(pid)) total += pssMB(c);
  return total;
};

const pct = (sorted: number[], p: number) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0;
const r1 = (x: number) => Math.round(x * 10) / 10;
const r2 = (x: number) => Math.round(x * 100) / 100;

/** Closed-loop HTTP load from this process. */
async function httpLoad(base: string, list: string[], clients: number, ms: number) {
  const latencies: number[] = [];
  let errors = 0;
  let next = 0;
  const t0 = performance.now();
  const end = t0 + ms;
  await Promise.all(
    Array.from({ length: clients }, async () => {
      while (performance.now() < end) {
        const path = list[next++ % list.length];
        const t = performance.now();
        try {
          const r = await fetch(base + path);
          await r.arrayBuffer();
          if (r.ok) latencies.push(performance.now() - t);
          else errors++;
        } catch {
          errors++;
        }
      }
    }),
  );
  return { latencies, errors, elapsedMs: performance.now() - t0 };
}

interface Target {
  name: string;
  /** The server's root process: CPU and memory are its tree's. */
  pid: number;
  load(
    list: string[],
    clients: number,
    ms: number,
  ): Promise<{
    latencies: number[];
    errors: number;
    elapsedMs: number;
  }>;
  /** Whether the load runs in this process (its CPU is then reported apart). */
  external: boolean;
  stop(): Promise<void>;
}

const waitFor = async (p: ChildProcess, out: () => string, re: RegExp, what: string) => {
  for (let i = 0; i < 200 && !re.test(out()); i++) {
    if (p.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!re.test(out())) throw new Error(`${what} did not start:\n${out().slice(-1500)}`);
};
const stopProcess = (p: ChildProcess) =>
  new Promise<void>((r) => {
    if (p.exitCode !== null || p.signalCode !== null) return r();
    p.once("exit", () => r());
    p.kill("SIGTERM");
  });
/** Servers and temp directories this run made: gone when the run ends, however it ends. */
const leftovers = { processes: new Set<ChildProcess>(), dirs: new Set<string>() };
const cleanUp = () => {
  for (const p of leftovers.processes) if (p.exitCode === null) p.kill("SIGKILL");
  for (const d of leftovers.dirs) rmSync(d, { recursive: true, force: true });
};
process.once("exit", cleanUp);
const tempDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  leftovers.dirs.add(d);
  return d;
};
/** Starts `p`, owned by this run: killed if it does not come up. */
const started = async (p: ChildProcess, out: () => string, re: RegExp, what: string) => {
  leftovers.processes.add(p);
  try {
    await waitFor(p, out, re, what);
  } catch (e) {
    p.kill("SIGKILL");
    throw e;
  }
};

async function workerdTarget(): Promise<Target> {
  const require = createRequire(import.meta.url);
  const bin: string = require("workerd").default;
  const dir = conformanceProject("bench-load");
  leftovers.dirs.add(dir);
  const [port] = await freePorts(1);
  const p = spawn(
    bin,
    [
      "serve",
      "--experimental",
      join(dir, "wrangler.json"),
      "-s",
      `http=127.0.0.1:${port}`,
      "--data-dir",
      tempDir("bench-wd-"),
    ],
    {
      cwd: dir,
      env: { ...env, WORKERD_ESBUILD: require.resolve("esbuild/bin/esbuild") },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let log = "";
  p.stdout?.on("data", (d) => (log += d));
  p.stderr?.on("data", (d) => (log += d));
  await started(p, () => log, /Listening/, "workerd");
  const base = `http://127.0.0.1:${port}`;
  return {
    name: "workerd",
    pid: p.pid as number,
    external: true,
    load: (list, clients, ms) => httpLoad(base, list, clients, ms),
    stop: () => stopProcess(p),
  };
}

async function nodeTarget(inProcess = false): Promise<Target> {
  const root = resolve(import.meta.dirname, "../..");
  if (!existsSync(join(root, "dist/node.js"))) throw new Error("run `pnpm build` first (dist/)");
  // As `cellb serve` runs (src/cli.ts asyncContextFrameArgs): AsyncLocalStorage on
  // AsyncContextFrame, the default from Node 24. On Node 22's async_hooks every promise pays for it.
  const frame =
    Number(process.versions.node.split(".")[0]) < 24 ? ["--experimental-async-context-frame"] : [];
  const p = spawn(
    process.execPath,
    [
      ...frame,
      join(root, "bench/runtime-server.mjs"),
      join(root, "conformance/projects/bench-load"),
      tempDir("bench-cb-"),
    ],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
  );
  let log = "";
  p.stdout?.on("data", (d) => (log += d));
  p.stderr?.on("data", (d) => (log += d));
  await started(p, () => log, /LISTENING \d+/, "cellb node");
  const base = `http://127.0.0.1:${/LISTENING (\d+)/.exec(log)?.[1]}`;
  return {
    name: inProcess ? "cellb-node-inproc" : "cellb-node",
    pid: p.pid as number,
    external: !inProcess,
    load: inProcess
      ? async (list, clients, ms) =>
          (
            await fetch(`${base}/__bench`, {
              method: "POST",
              body: JSON.stringify({ paths: list, clients, durationMs: ms }),
            })
          ).json()
      : (list, clients, ms) => httpLoad(base, list, clients, ms),
    stop: () => stopProcess(p),
  };
}

async function chromiumTarget(baseURL: string): Promise<Target> {
  const server = await chromium.launchServer({ executablePath: env.PW_CHROMIUM || undefined });
  const kill = () => server.close().catch(() => {});
  process.once("exit", () => server.process().kill("SIGKILL"));
  let browser: Awaited<ReturnType<typeof chromium.connect>>;
  let page: Awaited<ReturnType<typeof browser.newPage>>;
  try {
    browser = await chromium.connect(server.wsEndpoint());
    page = await browser.newPage({ baseURL });
    await page.goto("/projects/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const started = await page.evaluate((job) => (window as any).__startNode(job), {
      project: await bundleProjectForBrowser("bench-load"),
      scenario: "counter",
      paths: ["/hello"],
      pool: `bench-${Date.now().toString(36)}`,
    });
    expect(started.ok, started.error).toBe(true);
  } catch (e) {
    await kill(); // the browser does not outlive a failed start
    throw e;
  }
  return {
    name: "cellb-chromium",
    pid: server.process().pid as number,
    external: false,
    load: async (list, clients, ms) => {
      const r = await page.evaluate((bench) => (window as any).__nodeBench(bench), {
        paths: list,
        clients,
        durationMs: ms,
      });
      if (!r.ok) throw new Error(r.error);
      return r;
    },
    stop: async () => {
      await page.evaluate(() => (window as any).__stopNode?.()).catch(() => {});
      await browser.close();
      await server.close();
    },
  };
}

test("workerd vs CellB on Node vs CellB in Chromium under load", async ({ baseURL }) => {
  test.setTimeout(60 * 60_000);
  const results: Record<string, unknown>[] = [];
  for (const runtime of RUNTIMES) {
    const target =
      runtime === "workerd"
        ? await workerdTarget()
        : runtime === "node"
          ? await nodeTarget()
          : runtime === "node-inproc"
            ? await nodeTarget(true)
            : await chromiumTarget(baseURL as string);
    try {
      await new Promise((r) => setTimeout(r, 500));
      const idleRssMB = rssMB(target.pid);
      const idlePssMB = pssMB(target.pid);
      for (const workload of WORKLOADS) {
        const list = paths(workload);
        for (const clients of CLIENTS) {
          await target.load(list, clients, WARMUP_MS);
          const rss: number[] = [];
          const pss: number[] = [];
          const sampler = setInterval(() => {
            rss.push(rssMB(target.pid));
            pss.push(pssMB(target.pid));
          }, 200);
          const cpu0 = cpuSeconds(target.pid);
          const own0 = process.cpuUsage();
          const r = await target.load(list, clients, DURATION_MS);
          clearInterval(sampler);
          const secs = r.elapsedMs / 1000;
          const own = process.cpuUsage(own0);
          const sorted = r.latencies.sort((a, b) => a - b);
          const row = {
            runtime: target.name,
            workload,
            clients,
            rps: Math.round(sorted.length / secs),
            p50: r2(pct(sorted, 0.5)),
            p90: r2(pct(sorted, 0.9)),
            p99: r2(pct(sorted, 0.99)),
            max: r2(sorted.at(-1) ?? 0),
            errors: r.errors,
            cpuCores: r2((cpuSeconds(target.pid) - cpu0) / secs),
            clientCpuCores: target.external ? r2((own.user + own.system) / 1e6 / secs) : null,
            rssMBIdle: Math.round(idleRssMB),
            rssMBAvg: Math.round(rss.reduce((a, b) => a + b, 0) / Math.max(1, rss.length)),
            rssMBPeak: Math.round(Math.max(0, ...rss)),
            pssMBIdle: Math.round(idlePssMB),
            pssMBAvg: Math.round(pss.reduce((a, b) => a + b, 0) / Math.max(1, pss.length)),
            pssMBPeak: Math.round(Math.max(0, ...pss)),
          };
          results.push(row);
          console.log(
            `${row.runtime.padEnd(15)} ${workload.padEnd(6)} c=${String(clients).padStart(3)} ` +
              `${String(row.rps).padStart(6)} rps  p50 ${row.p50} p99 ${row.p99} ms  ` +
              `cpu ${row.cpuCores}${row.clientCpuCores === null ? "" : ` (+client ${row.clientCpuCores})`}  ` +
              `rss ${row.rssMBAvg}/${row.rssMBPeak} pss ${row.pssMBAvg}/${row.pssMBPeak} MB  err ${row.errors}`,
          );
        }
      }
    } finally {
      await target.stop();
    }
  }
  const out = {
    machine: {
      cpus: (await import("node:os")).cpus().length,
      cpuModel: (await import("node:os")).cpus()[0]?.model,
      memGB: r1((await import("node:os")).totalmem() / 2 ** 30),
      node: process.version,
    },
    config: { CLIENTS, DURATION_MS, WARMUP_MS, WORKLOADS, RUNTIMES, OBJECTS },
    results,
  };
  if (env.BENCH_JSON) writeFileSync(env.BENCH_JSON, `${JSON.stringify(out, null, 2)}\n`);
});
