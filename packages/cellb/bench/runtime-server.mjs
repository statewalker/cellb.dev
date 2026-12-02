#!/usr/bin/env node
// CellB on Node as runtimes-bench runs it (e2e-browser/probes/runtimes.probe.spec.ts): a project
// served over loopback HTTP by its own process, so its CPU and memory are measured apart from the
// load generator, as workerd's are. Cells are SQLite files in DATA (persistent, as workerd's
// --data-dir). Uses the built package (dist/), as a user of the published package would.
//
//   node bench/runtime-server.mjs <project-dir> <data-dir>     prints "LISTENING <port>"
//
// On Node 22 run it with --experimental-async-context-frame, as `cellb serve` does (the default
// from Node 24): AsyncLocalStorage on async_hooks costs every promise (about a third of the CPU
// of a Durable Object call, measured).
import http from "node:http";

const [dir, data] = process.argv.slice(2);
const dist = new URL("../dist/", import.meta.url);
const { MemFilesApi } = await import("@statewalker/webrun-files-mem");
const { loadNodeProject, nodeSqliteOpener } = await import(new URL("node.js", dist).href);
// Experiments: CELLB_SQLITE_PRAGMAS (e.g. "journal_mode=WAL; synchronous=NORMAL") is run on every
// cell database as it opens.
const open = nodeSqliteOpener(data, { pageCapture: false });
const pragmas = process.env.CELLB_SQLITE_PRAGMAS;
const openSql = pragmas
  ? (key) => {
      const db = open(key);
      for (const p of pragmas
        .split(";")
        .map((x) => x.trim())
        .filter(Boolean))
        db.exec(`PRAGMA ${p}`, []);
      return db;
    }
  : open;
const { runtime } = await loadNodeProject(dir, {
  openSql,
  files: new MemFilesApi(),
});
/** POST /__bench {paths, clients, durationMs}: closed-loop load inside this process (no HTTP). */
async function bench({ paths, clients, durationMs }) {
  const latencies = [];
  let errors = 0;
  let next = 0;
  const t0 = performance.now();
  const end = t0 + durationMs;
  await Promise.all(
    Array.from({ length: clients }, async () => {
      while (performance.now() < end) {
        const path = paths[next++ % paths.length];
        const t = performance.now();
        try {
          const r = await runtime.fetch(new Request(`http://bench${path}`));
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

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "POST" && req.url === "/__bench") {
      let body = "";
      for await (const c of req) body += c;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(await bench(JSON.parse(body))));
      return;
    }
    const r = await runtime.fetch(new Request(`http://bench${req.url}`, { method: req.method }));
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    res.writeHead(500).end(String(e));
  }
});
server.keepAliveTimeout = 60_000;
server.listen(0, "127.0.0.1", () => console.log(`LISTENING ${server.address().port}`));
const stop = async () => {
  server.close();
  await runtime.close();
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
