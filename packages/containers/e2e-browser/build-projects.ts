// Builds the examples (and the capabilities test project) for browsers (cellb build), served at
// /built/<name>/ by the e2e server, which runs this before it starts (playwright.config.ts).
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const pkg = fileURLToPath(new URL("..", import.meta.url));
const cli = fileURLToPath(new URL("../../cellb/bin/cellb.mjs", import.meta.url));
const projects: [string, string][] = [
  ...["python", "php", "node", "pool"].map((name): [string, string] => [`examples/${name}`, name]),
  // a Durable Object starting its container with capabilities (e2e-browser/capabilities.spec.ts)
  ["test/fixtures/capabilities-project", "capabilities"],
];
for (const [dir, name] of projects)
  execFileSync(process.execPath, [cli, "build", dir, "--out", `e2e-public/built/${name}`], {
    cwd: pkg,
    stdio: "inherit",
  });
