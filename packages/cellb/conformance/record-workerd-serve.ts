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
 * A scenario with `logs` also records what user code logged: the lines workerd writes on stdout
 * (console.log, info and debug, formatted as Node's util.format), masked and sorted. workerd
 * writes console.warn and console.error on stderr among its own messages, which are not recorded.
 */

import { spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import workerdBinary from "workerd";
import { startReferenceServer } from "../test/ws-reference-server.ts";
import { setFixedTimes } from "./asset-times.ts";
import { httpTarget } from "./http-target.ts";
import { projectDir } from "./projects.ts";
import { alignDocumentedDifferences, normalizeLogs, runScenario, scenarios } from "./scenarios.ts";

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
  // What the processes wrote on stdout after they listened, across restarts.
  let earlierStdout = "";
  const server = {
    origin: proc.origin,
    output: () => proc.output(),
    stdout: () => earlierStdout + proc.stdout(),
    // A `restart` step: the process stops (SIGINT) and starts again on the same data directory.
    restart: async () => {
      await proc.stop();
      earlierStdout += proc.stdout();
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

async function start(dir: string, data: string) {
  const port = await freePort();
  const proc = spawn(
    bin,
    [
      "serve",
      "--experimental",
      join(dir, "wrangler.jsonc"),
      "-s",
      `http=127.0.0.1:${port}`,
      "--data-dir",
      data,
    ],
    { cwd: dir, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  let stdout = "";
  let listening = false;
  const ready = new Promise<void>((res, rej) => {
    const onData = (b: Buffer) => {
      output += b.toString();
      if (output.includes("Listening on")) {
        listening = true;
        res();
      }
    };
    proc.stdout.on("data", (b: Buffer) => {
      if (listening) stdout += b.toString();
      onData(b);
    });
    proc.stderr.on("data", onData);
    proc.on("exit", (code) => rej(new Error(`workerd exited (${code}): ${output.trim()}`)));
    setTimeout(() => rej(new Error(`workerd did not start: ${output.trim()}`)), 30_000);
  });
  await ready;
  proc.removeAllListeners("exit");
  return {
    origin: `http://127.0.0.1:${port}`,
    output: () => output,
    stdout: () => stdout,
    stop: async () => {
      proc.kill("SIGINT");
      await new Promise((r) => proc.once("exit", r));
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
      logs = normalizeLogs(s.stdout().split("\n"), scenario);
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
