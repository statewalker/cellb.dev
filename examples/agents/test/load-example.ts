import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadProject } from "@statewalker/cellb/node";

// Worker code here reaches a server on 127.0.0.1: CellB, as workerd serve, refuses loopback and
// private addresses unless the host opens them (`network`, @statewalker/cellb 0.25+; typed loosely
// while the examples use the released 0.24).
const PRIVATE_NETWORK = { network: { allow: ["public", "private"] } } as object;

const examples = resolve(import.meta.dirname, "..");

/**
 * Loads an example on cellb (Node) with some of its vars replaced (the model endpoint): a
 * temporary `wrangler.json` whose `main` is the example's own file, so that its packages resolve
 * from this package's node_modules.
 */
export async function loadExample(name: string, vars: Record<string, string>) {
  const text = readFileSync(join(examples, name, "wrangler.jsonc"), "utf8");
  const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""));
  config.main = join(examples, name, config.main);
  config.vars = { ...config.vars, ...vars };
  const dir = mkdtempSync(join(tmpdir(), `agent-${name}-`));
  writeFileSync(join(dir, "wrangler.json"), JSON.stringify(config));
  return loadProject(dir, PRIVATE_NETWORK);
}
