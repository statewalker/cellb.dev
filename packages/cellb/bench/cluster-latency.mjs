#!/usr/bin/env node
// Single node vs cluster latency, and failover, of one SQLite Durable Object: the measurements
// https://flaviocopes.com/self-host-durable-objects/ made of workerd's cluster mode, repeated with
// workerd, CellB, and clusters that mix them, on one bucket of a local RustFS
// (statewalker/cellb.dev#681).
//
//   pnpm build && scripts/interop-env.sh node bench/cluster-latency.mjs
//   WORKERD_BIN=…/workerd SAMPLES=50 ROUNDS=5 BENCH_JSON=bench/results/cluster-latency.json \
//     scripts/interop-env.sh node bench/cluster-latency.mjs [latency] [failover]
//
// The Worker is the article's visit counter: `?page=` names a Durable Object, POST inserts a row
// (`record()`), GET counts the rows and reads the last one (`stats()`); each answer names the
// process that runs the object (`leader`).
//
// latency   For each setup, 5 warm-up requests then SAMPLES sequential requests per path, ROUNDS
//           times: GET and POST, to the object's leader and through a peer (which forwards it
//           over the cluster port). Reports median, p95, min and max over every round, and the
//           spread of the rounds' medians. One client, keep-alive HTTP/1.1, no concurrency.
// failover  For each 3-node cluster: SIGTERM the leader, then POST through a second node at once
//           (graceful); then SIGKILL the new leader, and POST through the third node every
//           POLL_MS until it answers (hard). Checks that each count is the last acknowledged one
//           plus one: no acknowledged write lost or applied twice.
//
// COUNT_S3=1 puts a counting proxy in front of RustFS and reports, per row, the bucket requests
// each request made (by method, and by the first segment of the key below the prefix); the proxy
// adds its own hop to each of them, so latency is measured without it.
// ONLY=1,5 runs some setups (their numbers in SETUPS, from 1).
//
// Every node and RustFS run on this one machine: the numbers are the runtimes' and the bucket's
// own costs, without a network between them.
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import os from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const require = createRequire(import.meta.url);
const RUSTFS = process.env.RUSTFS_ENDPOINT;
if (!RUSTFS) throw new Error("run under scripts/interop-env.sh (RUSTFS_ENDPOINT)");
const BUCKET = process.env.BENCH_BUCKET ?? "cells";
const SAMPLES = Number(process.env.SAMPLES ?? 50);
const ROUNDS = Number(process.env.ROUNDS ?? 5);
const WARMUP = 5;
const POLL_MS = Number(process.env.POLL_MS ?? 250);
const WORKERD = process.env.WORKERD_BIN || require("workerd").default || require("workerd");
const CELLB = join(HERE, "../bin/cellb.mjs");
const ONLY = process.env.ONLY?.split(",").map(Number);
/** Bucket requests seen by the proxy (COUNT_S3), by "METHOD kind". */
let s3Counts = {};
const ENDPOINT = process.env.COUNT_S3 ? await s3Proxy(new URL(RUSTFS)) : RUSTFS;
const RUN = mkdtempSync(join(os.tmpdir(), "cluster-latency-"));
const KEY = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
  b.toString(16).padStart(2, "0"),
).join("");
const env = {
  ...process.env,
  WORKERD_ESBUILD: require.resolve("esbuild/bin/esbuild"),
  WORKERD_CLUSTER_KEY: KEY,
  AWS_ENDPOINT_URL: ENDPOINT,
  AWS_REGION: "us-east-1",
  AWS_ACCESS_KEY_ID: "rustfsadmin",
  AWS_SECRET_ACCESS_KEY: "rustfssecret",
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((res) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });

// The article's Worker, with a wrangler.json both runtimes read.
const project = join(RUN, "visit-counter");
mkdirSync(project);
writeFileSync(
  join(project, "index.js"),
  `import { DurableObject } from "cloudflare:workers";
let nodeId;
let instances = 0;
const node = () => (nodeId ??= crypto.randomUUID().slice(0, 8));
export class VisitCounter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    instances++;
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS visits (id INTEGER PRIMARY KEY AUTOINCREMENT, recorded_at TEXT NOT NULL)");
  }
  record() {
    this.sql.exec("INSERT INTO visits (recorded_at) VALUES (?)", new Date().toISOString());
    return this.stats();
  }
  stats() {
    const row = this.sql.exec("SELECT COUNT(*) AS count, MAX(recorded_at) AS lastVisit FROM visits").one();
    return { count: row.count, lastVisit: row.lastVisit, leader: node(), instances };
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/whoami") return Response.json({ node: node() });
    const page = url.searchParams.get("page") ?? "home";
    const stub = env.VISITS.get(env.VISITS.idFromName(page));
    const result = request.method === "POST" ? await stub.record() : await stub.stats();
    return Response.json({ page, handledBy: node(), ...result });
  },
};
`,
);
writeFileSync(
  join(project, "wrangler.json"),
  JSON.stringify({
    name: "visit-counter",
    main: "index.js",
    compatibility_date: "2026-01-01",
    durable_objects: { bindings: [{ name: "VISITS", class_name: "VisitCounter" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["VisitCounter"] }],
  }),
);

/** A loopback proxy to RustFS that counts the requests it forwards. */
async function s3Proxy(target) {
  const upstream = new http.Agent({ keepAlive: true });
  const server = http.createServer((req, res) => {
    const [path] = (req.url ?? "").split("?");
    // /<bucket>/<prefix>/<kind>/…: the kind is the layout's top folder (v1/<kind>/…).
    const parts = path.split("/").filter(Boolean);
    const kind = parts.slice(2, parts[2] === "v1" ? 4 : 3).join("/") || "(bucket)";
    const k = `${req.method} ${kind}`;
    s3Counts[k] = (s3Counts[k] ?? 0) + 1;
    const fwd = http.request(
      {
        host: target.hostname,
        port: target.port,
        method: req.method,
        path: req.url,
        headers: req.headers,
        agent: upstream,
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    fwd.on("error", () => res.destroy());
    req.pipe(fwd);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  server.unref();
  return `http://127.0.0.1:${server.address().port}`;
}

const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
/** One request; resolves to { status, ms, body } or rejects on a connection error. */
function request(port, method, path, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const t = performance.now();
    const req = http.request(
      { host: "127.0.0.1", port, method, path, agent, timeout: timeoutMs },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (text += d));
        res.on("end", () => {
          const ms = performance.now() - t;
          let body;
          try {
            body = JSON.parse(text);
          } catch {
            body = text;
          }
          resolve({ status: res.statusCode, ms, body });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

const procs = new Set();
process.on("exit", () => {
  for (const p of procs) p.kill("SIGKILL");
});

/** Starts a node: kind "workerd" or "cellb"; prefix: the cluster's bucket prefix, or none. */
async function start(kind, name, prefix) {
  const [port, clusterPort] = [await freePort(), await freePort()];
  const data = mkdtempSync(join(RUN, `${name}-`));
  const bucket = `s3://${BUCKET}/${prefix}`;
  let cmd;
  let args;
  if (kind === "workerd") {
    cmd = WORKERD;
    args = ["serve", "--experimental", join(project, "wrangler.json")];
    args.push("-s", `http=127.0.0.1:${port}`, "--data-dir", data);
    if (prefix) args.push("--cluster-addr", `127.0.0.1:${clusterPort}`);
  } else if (prefix) {
    cmd = process.execPath;
    args = [CELLB, "serve", project, "--format", "workerd", "--bucket", bucket];
    args.push("--endpoint", ENDPOINT, "--cluster-key", KEY, "--data", data);
    args.push("--listen", `127.0.0.1:${port}`, "--internal-listen", `127.0.0.1:${clusterPort}`);
  } else {
    // A lone CellB node on local disk: the built package serving the project over HTTP.
    cmd = process.execPath;
    args = [join(HERE, "runtime-server.mjs"), project, data];
  }
  const p = spawn(cmd, args, {
    cwd: project,
    env: { ...env, WORKERD_CLUSTER_BUCKET: prefix ? bucket : "", PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  procs.add(p);
  const log = createWriteStream(join(RUN, `${name}.log`));
  let out = "";
  const onData = (d) => {
    log.write(d);
    if (out.length < 20_000) out += d;
  };
  p.stdout.on("data", onData);
  p.stderr.on("data", onData);
  const exited = new Promise((r) => p.once("exit", r));
  // runtime-server.mjs picks its own port and prints it.
  let httpPort = port;
  for (let i = 0; i < 300; i++) {
    if (p.exitCode !== null || p.signalCode !== null) break;
    const m = /LISTENING (\d+)/.exec(out);
    if (m) httpPort = Number(m[1]);
    const r = await request(httpPort, "GET", "/whoami", 1000).catch(() => undefined);
    if (r?.status === 200) {
      return { kind, name, port: httpPort, p, id: r.body.node, exited, out: () => out };
    }
    await sleep(100);
  }
  throw new Error(`${name} did not start:\n${out.slice(-3000)}`);
}

async function stop(node, signal = "SIGTERM") {
  const t = performance.now();
  if (node.p.exitCode === null && node.p.signalCode === null) node.p.kill(signal);
  await node.exited;
  procs.delete(node.p);
  return performance.now() - t;
}

const quantile = (sorted, q) =>
  sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
const r2 = (x) => Math.round(x * 100) / 100;
function summary(samples, roundMedians) {
  const s = [...samples].sort((a, b) => a - b);
  const m = [...roundMedians].sort((a, b) => a - b);
  return {
    n: s.length,
    median: r2(quantile(s, 0.5)),
    p95: r2(quantile(s, 0.95)),
    min: r2(s[0]),
    max: r2(s[s.length - 1]),
    roundMedians: [r2(m[0]), r2(m[m.length - 1])],
  };
}

/** The setups the article measured, each as the kinds of its nodes (the first one leads). */
const SETUPS = [
  { name: "workerd, single node (local disk)", nodes: ["workerd"], local: true },
  { name: "CellB, single node (local disk)", nodes: ["cellb"], local: true },
  { name: "workerd, 1-node cluster", nodes: ["workerd"] },
  { name: "CellB, 1-node cluster", nodes: ["cellb"] },
  { name: "workerd × 3", nodes: ["workerd", "workerd", "workerd"] },
  { name: "CellB × 3", nodes: ["cellb", "cellb", "cellb"] },
  { name: "workerd leads, CellB peers", nodes: ["workerd", "cellb", "cellb"] },
  { name: "CellB leads, workerd peers", nodes: ["cellb", "workerd", "workerd"] },
];

async function startSetup(setup, tag) {
  const prefix = setup.local ? undefined : `latency-${Date.now()}-${tag}`;
  const nodes = [];
  for (const [i, kind] of setup.nodes.entries())
    nodes.push(await start(kind, `${tag}-${i + 1}-${kind}`, prefix));
  return nodes;
}

/** Asserts that a POST's count follows the last acknowledged one (none lost, none twice). */
function checkCount(state, r, where) {
  if (r.status !== 200) throw new Error(`${where}: HTTP ${r.status} ${JSON.stringify(r.body)}`);
  if (state.count !== undefined && r.body.count !== state.count + 1)
    state.anomalies.push(`${where}: count ${r.body.count} after ${state.count}`);
  state.count = r.body.count;
}

async function latency(setup, tag) {
  const nodes = await startSetup(setup, tag);
  const [leader, peer] = nodes;
  const page = "/?page=pricing";
  const state = { count: undefined, anomalies: [] };
  // The first write claims the object for the node it reaches.
  checkCount(state, await request(leader.port, "POST", page), "claim");
  const owner = (await request(leader.port, "GET", page)).body.leader;
  if (owner !== leader.id) throw new Error(`${setup.name}: ${owner} leads, not ${leader.id}`);
  const paths = [
    ["GET", "leader", leader],
    ["POST", "leader", leader],
  ];
  if (peer) paths.push(["GET", "via peer", peer], ["POST", "via peer", peer]);
  const rows = [];
  let last;
  for (const [method, to, node] of paths) {
    const samples = [];
    const medians = [];
    s3Counts = {};
    for (let round = 0; round < ROUNDS; round++) {
      const ms = [];
      for (let i = 0; i < WARMUP + SAMPLES; i++) {
        const r = await request(node.port, method, page);
        last = r;
        if (method === "POST") checkCount(state, r, `${method} ${to}`);
        else if (r.status !== 200) throw new Error(`${method} ${to}: HTTP ${r.status}`);
        if (r.body.leader !== leader.id)
          state.anomalies.push(`${method} ${to}: served by ${r.body.leader}`);
        if (i >= WARMUP) ms.push(r.ms);
      }
      samples.push(...ms);
      medians.push(summary(ms, [0]).median);
    }
    const row = { setup: setup.name, method, to, entry: node.kind, ...summary(samples, medians) };
    // Constructor runs on the leader so far: more than one means the object was built again.
    row.instances = last?.body.instances;
    if (process.env.COUNT_S3) {
      const requests = ROUNDS * (WARMUP + SAMPLES);
      row.bucketPerRequest = Object.fromEntries(
        Object.entries(s3Counts)
          .sort()
          .map(([k, v]) => [k, r2(v / requests)]),
      );
    }
    rows.push(row);
    console.log(
      `${setup.name.padEnd(34)} ${method.padEnd(4)} ${to.padEnd(8)} median ${row.median} p95 ${row.p95} min ${row.min} max ${row.max} (round medians ${row.roundMedians.join("–")}, instances ${row.instances})${row.bucketPerRequest ? ` bucket ${JSON.stringify(row.bucketPerRequest)}` : ""}`,
    );
  }
  for (const n of nodes) await stop(n);
  if (state.anomalies.length) console.log(`  anomalies: ${state.anomalies.join("; ")}`);
  return { rows, anomalies: state.anomalies };
}

async function failover(setup, tag) {
  const nodes = await startSetup(setup, tag);
  const [a, b, c] = nodes;
  const page = "/?page=failover";
  const state = { count: undefined, anomalies: [] };
  for (const n of nodes) checkCount(state, await request(n.port, "POST", page), `POST ${n.name}`);
  const result = { setup: setup.name, kinds: setup.nodes, ids: nodes.map((n) => n.id) };
  /** The node a leader id names: its kind and position, or the id itself. */
  const who = (id) => {
    const i = nodes.findIndex((n) => n.id === id);
    return i < 0 ? `unknown ${id}` : `${nodes[i].kind} ${i + 1}`;
  };

  /**
   * POSTs through `node` every POLL_MS until one is acknowledged; checks its count. A request
   * not answered in `timeoutMs` counts as failed (it may still have been applied).
   */
  const writeUntilAcked = async (node, where, timeoutMs = 2000) => {
    const t = performance.now();
    let r;
    let failed = 0;
    for (;;) {
      r = await request(node.port, "POST", page, timeoutMs).catch((e) => ({
        status: 0,
        body: e.message,
      }));
      if (r.status === 200) break;
      failed++;
      await sleep(POLL_MS);
    }
    checkCount(state, r, where);
    return {
      ackedAfterMs: Math.round(performance.now() - t),
      requestMs: r2(r.ms),
      failedRequests: failed,
      servedBy: who(r.body.leader),
    };
  };

  // Graceful: SIGTERM the leader and write through b while it drains, then once it has exited
  // (as the article did, after `docker stop`): b restores the object and leads it.
  const stopping = stop(a, "SIGTERM");
  const duringDrain = await writeUntilAcked(b, "during drain", 10_000);
  const stopMs = Math.round(await stopping);
  const afterStop = await writeUntilAcked(b, "after stop");
  result.graceful = { stopped: a.kind, stopMs, duringDrain, afterStop };
  if (afterStop.servedBy !== who(b.id)) {
    state.anomalies.push(`after stop: ${afterStop.servedBy} leads, not ${who(b.id)}`);
  }

  // Hard: SIGKILL b while it leads; c gets the object once b's lease runs out.
  const t1 = performance.now();
  await stop(b, "SIGKILL");
  const hard = await writeUntilAcked(c, "hard");
  result.hard = { killed: b.kind, ...hard, ackedAfterMs: Math.round(performance.now() - t1) };
  result.finalCount = state.count;
  result.anomalies = state.anomalies;
  await stop(c);
  console.log(JSON.stringify(result));
  return result;
}

const which = process.argv.slice(2);
const want = (s) => which.length === 0 || which.includes(s);
const results = {
  date: new Date().toISOString(),
  machine: {
    cpu: os.cpus()[0].model,
    cpus: os.cpus().length,
    memGB: Math.round(os.totalmem() / 2 ** 30),
    os: `${os.type()} ${os.release()}`,
    node: process.version,
  },
  workerd: await new Promise((res) => {
    const p = spawn(WORKERD, ["--version"]);
    let v = "";
    p.stdout.on("data", (d) => (v += d));
    p.on("exit", () => res(v.trim().split("\n")[0]));
  }),
  cellb: require("../package.json").version,
  samples: SAMPLES,
  rounds: ROUNDS,
  warmup: WARMUP,
  latency: [],
  failover: [],
};
console.log(`run dir ${RUN}; ${results.workerd}; cellb ${results.cellb}`);
let tag = 0;
if (want("latency"))
  for (const [i, setup] of SETUPS.entries())
    if (!ONLY || ONLY.includes(i + 1)) results.latency.push(await latency(setup, `l${++tag}`));
if (want("failover"))
  for (const [i, setup] of SETUPS.entries())
    if (setup.nodes.length === 3 && (!ONLY || ONLY.includes(i + 1)))
      results.failover.push(await failover(setup, `f${++tag}`));
if (process.env.BENCH_JSON)
  writeFileSync(process.env.BENCH_JSON, `${JSON.stringify(results, null, 2)}\n`);
agent.destroy();
