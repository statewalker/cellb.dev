// Clones Cloudflare OS (Apache-2.0, github.com/cloudflare/cloudflare-os) into `.cloudflare-os` at the
// revision this example was checked against, and installs its dependencies. CLOUDFLARE_OS_REF
// picks another revision; CLOUDFLARE_OS_DIR, read by the runners, points them at a checkout elsewhere.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { EXAMPLE_DIR } from "../src/cfos.ts";

export const CHECKED_REF = "2b51c1983aec2d6cf31822b8d540130f38c9aaf3";
const ref = process.env.CLOUDFLARE_OS_REF ?? CHECKED_REF;
const dir = join(EXAMPLE_DIR, ".cloudflare-os");
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "inherit" });

if (!existsSync(dir)) {
  execFileSync("git", ["init", "-q", dir], { stdio: "inherit" });
  git("remote", "add", "origin", "https://github.com/cloudflare/cloudflare-os.git");
}
git("fetch", "--depth", "1", "origin", ref);
git("checkout", "-q", "FETCH_HEAD");
// Its packageManager field pins pnpm 11 (corepack provides it).
execFileSync("pnpm", ["install", "--frozen-lockfile"], { cwd: dir, stdio: "inherit" });
console.log(`Cloudflare OS ${ref} in ${dir}`);
