// CamelRun served by cellb on Node: `pnpm start [port]` (8788). Its data and secrets stay in
// `.work/start`, so agents and their history are there again at the next start.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadProject } from "@statewalker/cellb/node";
import { EXAMPLE_DIR, newSecrets, writeProject } from "../src/project.ts";
import { serveNode } from "../src/serve-node.ts";

const port = Number(process.argv[2] ?? 8788);
const work = join(EXAMPLE_DIR, ".work/start");
const data = join(work, "data");
mkdirSync(data, { recursive: true });
const secretsFile = join(work, "secrets.json");
if (!existsSync(secretsFile))
  writeFileSync(secretsFile, JSON.stringify(await newSecrets()), { mode: 0o600 });
const secrets = JSON.parse(readFileSync(secretsFile, "utf8"));

writeProject(join(work, "project"), {
  ...secrets,
  TOOL_IDENTITY_ISSUER: `http://localhost:${port}/v2`,
});
const project = await loadProject(join(work, "project"), { data });
const server = await serveNode((request) => project.fetch(request), { port });
console.log(`CamelRun on cellb: ${server.url}\nadmin key: ADMIN_SECRET in ${secretsFile}`);

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, async () => {
    await server.close();
    await project.close();
    process.exit(0);
  });
