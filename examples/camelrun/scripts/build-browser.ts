// CamelRun for the browser test: `cellb build` of the project into browser/public/app. The secrets
// in it are this build's own; a page that serves such a folder gives them to whoever opens it.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { buildProject } from "@statewalker/cellb/node";
import { EXAMPLE_DIR, newSecrets, writeProject } from "../src/project.ts";

const project = join(EXAMPLE_DIR, ".work/browser/project");
const out = join(EXAMPLE_DIR, "browser/public/app");
writeProject(project, {
  ...(await newSecrets()),
  TOOL_IDENTITY_ISSUER: "http://camelrun.local/v2",
});
rmSync(out, { recursive: true, force: true });
await buildProject(project, out);
