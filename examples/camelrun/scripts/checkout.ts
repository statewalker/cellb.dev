// Clones CamelRun (MIT, github.com/qaml-ai/run) into `.camelrun` at the revision this example was
// checked against, installs its dependencies without their install scripts, and builds its self-host
// bundle. CAMELRUN_REF picks another revision; CAMELRUN_DIR, read by the other scripts and the
// tests, points them at a checkout elsewhere.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { EXAMPLE_DIR } from "../src/project.ts";

const CHECKED_REF = "d781d273a680089336f0313880bb8614bf7fb1f3";
const ref = process.env.CAMELRUN_REF ?? CHECKED_REF;
const dir = join(EXAMPLE_DIR, ".camelrun");
const run = (cwd: string, command: string, ...args: string[]) =>
  execFileSync(command, args, {
    cwd,
    stdio: "inherit",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });

if (!existsSync(dir)) {
  run(EXAMPLE_DIR, "git", "init", "-q", dir);
  run(dir, "git", "remote", "add", "origin", "https://github.com/qaml-ai/run.git");
}
run(dir, "git", "fetch", "--depth", "1", "origin", ref);
run(dir, "git", "checkout", "-q", "FETCH_HEAD");
run(join(dir, "v2"), "npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund");
run(join(dir, "v2"), "npm", "run", "build:self-host");
console.log(`CamelRun ${ref} in ${dir}`);
