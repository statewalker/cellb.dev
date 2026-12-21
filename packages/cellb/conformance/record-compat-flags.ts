/**
 * Records how the pinned workerd compiles a compatibility date and a list of flags: for each
 * configuration below, `workerd serve` runs a Worker that answers with the flags its
 * `Cloudflare.compatibilityFlags` has on, written to conformance/workerd-compat-flags-compiled.json:
 *   WORKERD_ESBUILD=node_modules/.bin/esbuild npx tsx conformance/record-compat-flags.ts
 * test/p274-compat-flags.test.ts checks src/project/compatibility-flags.ts against it. Dates must
 * not be after the day it runs (workerd refuses a date in the future).
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import workerdBinary from "workerd";

/** Dates either side of the enable dates of the flags CellB honours, with flags both ways. */
const CASES: { date: string; flags: string[] }[] = [
  { date: "2021-01-01", flags: [] },
  { date: "2022-03-21", flags: [] },
  {
    date: "2024-01-01",
    flags: ["nodejs_als", "global_navigator", "websocket_standard_binary_type"],
  },
  { date: "2024-09-22", flags: ["nodejs_compat"] },
  { date: "2024-09-23", flags: ["nodejs_compat"] },
  { date: "2025-04-01", flags: ["nodejs_compat_v2"] },
  { date: "2025-05-19", flags: ["nodejs_compat", "no_global_navigator"] },
  { date: "2025-09-01", flags: ["enable_nodejs_http_modules", "cache_option_enabled"] },
  { date: "2026-02-24", flags: ["delete_all_preserves_alarm", "pedantic_wpt"] },
  { date: "2026-03-17", flags: ["no_websocket_standard_binary_type"] },
  { date: "2026-08-03", flags: [] },
  { date: "2026-08-04", flags: [] },
  { date: "2026-12-17", flags: [] },
  { date: "2026-12-17", flags: ["no_nodejs_compat"] },
  { date: "2026-12-17", flags: ["no_nodejs_compat", "no_nodejs_compat_v2"] },
  { date: "2026-12-17", flags: ["disable_nodejs_process_v2", "disable_navigator_language"] },
];

const bin =
  typeof workerdBinary === "string"
    ? workerdBinary
    : (workerdBinary as unknown as { default: string }).default;

const freePort = () =>
  new Promise<number>((res) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => res(port));
    });
  });

async function compiled(date: string, flags: string[]): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "workerd-flags-"));
  writeFileSync(
    join(dir, "index.js"),
    "export default { fetch() { const f = Cloudflare.compatibilityFlags; " +
      "return Response.json(Object.keys(f).filter((k) => f[k] === true)); } };",
  );
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "flags",
      main: "index.js",
      compatibility_date: date,
      compatibility_flags: flags,
    }),
  );
  const port = await freePort();
  const proc = spawn(
    bin,
    ["serve", "--experimental", join(dir, "wrangler.jsonc"), "-s", `http=127.0.0.1:${port}`],
    { cwd: dir, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  try {
    await new Promise<void>((res, rej) => {
      const onData = (b: Buffer) => {
        output += b.toString();
        if (output.includes("Listening on")) res();
      };
      proc.stdout.on("data", onData);
      proc.stderr.on("data", onData);
      proc.on("exit", (code) => rej(new Error(`workerd exited (${code}): ${output.trim()}`)));
      setTimeout(() => rej(new Error(`workerd did not start: ${output.trim()}`)), 30_000);
    });
    return (await (await fetch(`http://127.0.0.1:${port}/`)).json()) as string[];
  } finally {
    proc.removeAllListeners("exit");
    proc.kill("SIGINT");
    await new Promise((r) => proc.once("exit", r));
    rmSync(dir, { recursive: true, force: true });
  }
}

const version = await new Promise<string>((res) => {
  const p = spawn(bin, ["--version"]);
  let s = "";
  p.stdout.on("data", (b) => (s += b));
  p.on("exit", () => res(s.trim().split("\n")[0]));
});
const cases = [];
for (const c of CASES) cases.push({ ...c, on: await compiled(c.date, c.flags) });
const out = resolve(import.meta.dirname, "workerd-compat-flags-compiled.json");
writeFileSync(out, `${JSON.stringify({ workerd: version, cases }, null, 2)}\n`);
console.log(`${out}: ${cases.length} configurations`);
