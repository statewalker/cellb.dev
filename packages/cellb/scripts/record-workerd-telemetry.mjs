// Records what the real `workerd serve` (the `workerd` devDependency) POSTs to an OTLP/HTTP
// collector for test/fixtures/telemetry/telemetry-probe.js, the reference P93 compares CellB with:
//
//   WORKERD_ESBUILD=/path/to/esbuild node scripts/record-workerd-telemetry.mjs
//
// It writes test/fixtures/telemetry/workerd-<date>-otlp-json.json (GET /hello?x=1, GET /err,
// POST /alarm with body "hi", over http/json) and workerd-<date>-err-{traces,logs}.pb (GET /err
// over http/protobuf), <date> being workerd's own (`workerd --version`). The requests go through
// curl, so they carry only `accept: */*` and `user-agent: probe/1` (and Host); the server listens
// on localhost:8799, the origin P93 asks CellB for. Point P93 at the new files after recording.
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const here = resolve(import.meta.dirname, "../test/fixtures/telemetry");
const workerd = createRequire(import.meta.url)("workerd");
const bin = process.env.WORKERD_BIN ?? workerd.default ?? workerd;
const version = execFileSync(bin, ["--version"]).toString().trim().split("\n")[0]; // workerd 2026-12-17
const date = version.split(" ")[1];
const release = JSON.parse(
  execFileSync("node", ["-p", "JSON.stringify(require('workerd/package.json'))"], {
    cwd: resolve(import.meta.dirname, ".."),
  }).toString(),
).version;

async function record(protocol, paths) {
  const received = [];
  const collector = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received.push({
        path: req.url,
        contentType: req.headers["content-type"],
        body: Buffer.concat(chunks),
      });
      res.writeHead(200, { "content-type": req.headers["content-type"] });
      res.end(protocol === "http/json" ? "{}" : "");
    });
  });
  await new Promise((r) => collector.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "otelprobe-"));
  const data = mkdtempSync(join(tmpdir(), "otelprobe-data-"));
  cpSync(join(here, "telemetry-probe.js"), join(dir, "telemetry-probe.js"));
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "otelprobe",
      main: "telemetry-probe.js",
      compatibility_date: "2026-12-01",
      durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Counter"] }],
    }),
  );
  const args = ["serve", "--experimental", join(dir, "wrangler.jsonc")];
  args.push("-s", "http=127.0.0.1:8799", "--data-dir", data);
  const proc = spawn(bin, args, {
    cwd: dir,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.address().port}`,
      OTEL_EXPORTER_OTLP_PROTOCOL: protocol,
    },
  });
  let output = "";
  await new Promise((res, rej) => {
    const on = (b) => {
      output += b;
      if (output.includes("Listening on")) res();
    };
    proc.stdout.on("data", on);
    proc.stderr.on("data", on);
    proc.on("exit", (code) => rej(new Error(`workerd exited (${code}): ${output}`)));
  });
  proc.removeAllListeners("exit");
  for (const p of paths) {
    const curl = ["-s", "-o", "/dev/null", "-X", p.method];
    curl.push("-H", "user-agent: probe/1", "-H", "accept: */*");
    // curl's own content-type for --data-binary is left out
    if (p.body) curl.push("--data-binary", p.body, "-H", "content-type:");
    execFileSync("curl", [...curl, `http://localhost:8799${p.path}`]);
    await new Promise((r) => setTimeout(r, 1500)); // the alarm, and each invocation's export
  }
  await new Promise((r) => setTimeout(r, 3000));
  proc.kill("SIGINT");
  await new Promise((r) => proc.once("exit", r));
  collector.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
  return received;
}

const json = await record("http/json", [
  { method: "GET", path: "/hello?x=1" },
  { method: "GET", path: "/err" },
  { method: "POST", path: "/alarm", body: "hi" },
]);
const recordedWith = `workerd ${release} (${date}), OTEL_EXPORTER_OTLP_PROTOCOL=http/json; requests: GET /hello?x=1, GET /err, POST /alarm (body hi), each with accept */* and user-agent probe/1; probe: telemetry-probe.js`;
const requests = json.map((r) => ({
  path: r.path,
  contentType: r.contentType,
  body: JSON.parse(r.body.toString("utf8")),
}));
writeFileSync(
  join(here, `workerd-${date}-otlp-json.json`),
  `${JSON.stringify({ recordedWith, requests }, null, 2)}\n`,
);
const pb = await record("http/protobuf", [{ method: "GET", path: "/err" }]);
for (const signal of ["traces", "logs"])
  writeFileSync(
    join(here, `workerd-${date}-err-${signal}.pb`),
    pb.find((r) => r.path === `/v1/${signal}`).body,
  );
console.log(`${version}: ${json.length} + ${pb.length} requests recorded`);
