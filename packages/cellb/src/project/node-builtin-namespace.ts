/**
 * The namespace of a Node.js built-in a Node bundle leaves to Node, loaded synchronously, for
 * workerd's `require()` (workerd-require.ts): Node's `require()` of an ES module gives its
 * namespace, here of a module of its own that re-exports the built-in's, the instance the
 * bundle's static imports of it get.
 */
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const requireModule = createRequire(import.meta.url);
const namespaces = new Map<string, object>();
let dir: string | undefined;

/** The namespace of the Node.js built-in `spec` (`node:path`). */
export function builtinNamespace(spec: string): object {
  let ns = namespaces.get(spec);
  if (ns) return ns;
  dir ??= mkdtempSync(join(tmpdir(), "cellb-builtins-"));
  const file = join(dir, `${encodeURIComponent(spec)}.mjs`);
  if (!existsSync(file)) writeFileSync(file, `export * as ns from ${JSON.stringify(spec)};\n`);
  ns = (requireModule(file) as { ns: object }).ns;
  namespaces.set(spec, ns);
  return ns;
}
