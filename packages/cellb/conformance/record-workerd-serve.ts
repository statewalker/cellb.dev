/**
 * Runs scenarios on the real workerd (`workerd serve`, the pinned `workerd` devDependency),
 * straight from each project's wrangler.jsonc, and writes the transcripts to
 * conformance/golden-workerd-serve/<name>.json:
 *   npx tsx conformance/record-workerd-serve.ts [name...]
 * It is the judge of CellB's `workerd` storage format (ids from workerd's `uniqueKey`, workerd's
 * tables), where Miniflare's (record-workerd.ts) derives other ids. It prints, per scenario,
 * whether workerd agrees with celld's golden (for information only). Projects that workerd serve
 * refuses (a binding it does not serve, a celld-only flag) are skipped and listed.
 *
 * A scenario with `logs` also records what user code logged, formatted as Node's util.format,
 * masked and sorted: the lines workerd writes for the Worker's console once it listens,
 * console.log, info and debug on stdout, console.warn and error (and workerd's warnings about the
 * Worker's code) on stderr, where workerd's own messages are left out (workerd-logs.ts).
 */

import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { isDeepStrictEqual } from "node:util";
import workerdBinary from "workerd";
import { startReferenceServer } from "../test/ws-reference-server.ts";
import { setFixedTimes } from "./asset-times.ts";
import { httpTarget } from "./http-target.ts";
import { projectDir } from "./projects.ts";
import { alignDocumentedDifferences, normalizeLogs, runScenario, scenarios } from "./scenarios.ts";
import { messagesOfWrites, workerConsole } from "./workerd-logs.ts";

const here = import.meta.dirname;
const root = resolve(here, "../../..");
// The binary itself: node_modules/.bin/workerd is a Node wrapper that a signal would stop
// without stopping workerd.
// The binary's path: the package's default export, or its `default` under some loaders (as in
// e2e/workerd-interop.ts).
const bin =
  typeof workerdBinary === "string"
    ? workerdBinary
    : (workerdBinary as unknown as { default: string }).default;
const out = resolve(here, "golden-workerd-serve");
const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(scenarios);
mkdirSync(out, { recursive: true });

const freePort = () =>
  new Promise<number>((res) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => res(port));
    });
  });

async function serve(source: string) {
  // From a copy: workerd's bundler writes .wrangler/ next to the config.
  const dir = mkdtempSync(join(tmpdir(), "workerd-project-"));
  cpSync(source, dir, { recursive: true });
  // One mtime for every asset, as CellB's targets give them: ETags compare exactly.
  setFixedTimes(dir);
  const data = mkdtempSync(join(tmpdir(), "workerd-serve-"));
  let proc = await start(dir, data);
  // What the processes wrote for the Worker's console after they listened, across restarts:
  // on stdout, and on stderr.
  let earlierStdout = "";
  let earlierConsole: string[] = [];
  const server = {
    origin: proc.origin,
    output: () => proc.output(),
    stdout: () => earlierStdout + proc.stdout(),
    console: () => [...earlierConsole, ...proc.console()],
    // A `restart` step: the process stops (SIGINT) and starts again on the same data directory.
    restart: async () => {
      await proc.stop();
      earlierStdout += proc.stdout();
      earlierConsole = [...earlierConsole, ...proc.console()];
      proc = await start(dir, data);
      server.origin = proc.origin;
    },
    stop: async () => {
      await proc.stop();
      rmSync(data, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return server;
}

// workerd's stderr is read one write at a time where Linux can (packet mode: messages of
// several lines stay whole, workerd-logs.ts): through a FIFO whose writing end perl puts in
// packet mode (O_DIRECT, which Node cannot set) before it runs workerd in its place. Elsewhere it
// is a plain pipe, whose reads may join writes or cut one: each line is then a message.
const PAGE = process.platform === "linux" ? Number(execFileSync("getconf", ["PAGESIZE"])) : 0;
const PACKET_MODE =
  "fcntl(STDERR, F_SETFL, fcntl(STDERR, F_GETFL, 0) | O_DIRECT) or die $!; exec { $ARGV[0] } @ARGV or die $!";
if (!PAGE)
  console.log(
    "stderr is read without packet mode (Linux only): the later lines of a message of workerd's own over several lines stay in a scenario's logs",
  );

/** A FIFO: its writing end for the process, its reading end as a stream. */
function fifo(): { fd: number; stream: Socket } {
  const dir = mkdtempSync(join(tmpdir(), "workerd-stderr-"));
  const path = join(dir, "stderr");
  execFileSync("mkfifo", [path]);
  const read = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  const fd = openSync(path, constants.O_WRONLY);
  rmSync(dir, { recursive: true });
  return { fd, stream: new Socket({ fd: read, readable: true, writable: false }) };
}

async function start(dir: string, data: string) {
  const port = await freePort();
  const args = [
    "serve",
    "--experimental",
    join(dir, "wrangler.jsonc"),
    "-s",
    `http=127.0.0.1:${port}`,
    "--data-dir",
    data,
  ];
  const err = PAGE ? fifo() : undefined;
  const proc = err
    ? spawn("perl", ["-MFcntl", "-e", PACKET_MODE, bin, ...args], {
        cwd: dir,
        stdio: ["ignore", "pipe", err.fd],
      })
    : spawn(bin, args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  if (err) closeSync(err.fd);
  const stderr = err?.stream ?? (proc.stderr as Readable);
  const stderrClosed = new Promise((r) => stderr.once("close", r));
  let output = "";
  let stdout = "";
  let listening = false;
  // What stderr gave: the process's writes one by one, or the reads of a plain pipe.
  const reads: Buffer[] = [];
  const decoder = new StringDecoder("utf8");
  const ready = new Promise<void>((res, rej) => {
    const onData = (text: string) => {
      output += text;
      if (!listening && output.includes("Listening on")) {
        listening = true;
        res();
      }
    };
    proc.stdout.on("data", (b: Buffer) => {
      if (listening) stdout += b.toString();
      onData(b.toString());
    });
    stderr.on("data", (b: Buffer) => {
      reads.push(b);
      onData(decoder.write(b));
    });
    proc.on("error", rej);
    proc.on("exit", (code) => rej(new Error(`workerd exited (${code}): ${output.trim()}`)));
    setTimeout(() => rej(new Error(`workerd did not start: ${output.trim()}`)), 30_000);
  });
  await ready;
  proc.removeAllListeners("exit");
  return {
    origin: `http://127.0.0.1:${port}`,
    output: () => output,
    stdout: () => stdout,
    /** What the Worker's console wrote on stderr once the process listened. */
    console: () => {
      const messages = PAGE
        ? messagesOfWrites(reads, PAGE)
        : (Buffer.concat(reads)
            .toString()
            .match(/[^\n]*\n|[^\n]+$/g) ?? []);
      const listened = messages.findIndex((m) => m.startsWith("Listening on"));
      return workerConsole(messages.slice(listened + 1));
    },
    stop: async () => {
      proc.kill("SIGINT");
      await Promise.all([new Promise((r) => proc.once("close", r)), stderrClosed]);
    },
  };
}

const version = (await new Promise<string>((res) => {
  const p = spawn(bin, ["--version"]);
  let s = "";
  p.stdout.on("data", (b) => (s += b));
  p.on("exit", () => res(s.trim().split("\n")[0]));
})) as string;

const summary = { agree: [] as string[], differ: [] as string[], skipped: [] as string[] };
for (const name of names) {
  const scenario = scenarios[name];
  const ref = scenario.wsServer ? await startReferenceServer() : undefined;
  let server: Awaited<ReturnType<typeof serve>> | undefined;
  try {
    server = await serve(projectDir(name));
    const s = server;
    const target = httpTarget(s.origin, ref ? `ws://127.0.0.1:${ref.port}` : undefined);
    target.restart = async () => {
      await s.restart();
      target.origin = s.origin;
    };
    // What the process printed about the config before it listened (its stderr: services'
    // warnings), as workerd prints it at each start.
    target.hostLog = () => {
      const head = s.output().split("Listening on")[0];
      return head.split("\n").filter((line) => line !== "");
    };
    const transcript = JSON.parse(
      JSON.stringify(await runScenario(target, scenario))
        .split(root)
        .join("{root}"),
    );
    let logs: string[] | undefined;
    if (scenario.logs) {
      await new Promise((r) => setTimeout(r, scenario.settleMs ?? 1500));
      logs = normalizeLogs([...s.stdout().split("\n"), ...s.console()], scenario);
    }
    writeFileSync(
      join(out, `${name}.json`),
      `${JSON.stringify({ workerd: version, transcript, ...(logs ? { logs } : {}) }, null, 2)}\n`,
    );
    const goldenFile = resolve(here, "golden", `${name}.json`);
    const celld = existsSync(goldenFile)
      ? JSON.parse(readFileSync(goldenFile, "utf8")).transcript
      : undefined;
    if (celld && isDeepStrictEqual(alignDocumentedDifferences(transcript, celld), celld)) {
      summary.agree.push(name);
      console.log(`✓ ${name} agrees with celld`);
    } else {
      summary.differ.push(name);
      console.log(`~ ${name}: differs from celld`);
    }
  } catch (e) {
    summary.skipped.push(name);
    console.log(`- ${name}: ${(e as Error).message.split("\n").slice(0, 2).join(" ")}`);
  } finally {
    await server?.stop();
    await ref?.close();
  }
}
console.log(
  `\n${summary.agree.length} agree, ${summary.differ.length} differ, ${summary.skipped.length} skipped`,
);
console.log(`differ: ${summary.differ.join(" ")}`);
console.log(`skipped: ${summary.skipped.join(" ")}`);
