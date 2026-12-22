/**
 * A `no_bundle` project's modules on Node, read as `workerd serve` reads them
 * (server/cli/wrangler.rs's `unbundled`, statewalker/cellb.dev#560): `main`, which must be a `.js`
 * or `.mjs` ES module, then every other file of its folder (`node_modules` and names starting with
 * a dot left out, folders walked in name order), each the module its type makes it, named by its
 * path from that folder (`index.js`, `lib/other.js`). A file of no type is no module.
 *
 * The types are wrangler's module rules: the project's `rules`, then the defaults (`.js` and
 * `.mjs` ES modules, `.cjs` CommonJS, `.wasm`, `.txt`, `.html` and `.sql` text, `.bin` data),
 * which are all `workerd serve` reads (it refuses a `rules` field). The modules load one by one, as
 * a Worker Loader's code does: each has its own `import.meta` (`file:///bundle/<name>`, `main` for
 * `main` alone), and `import()` finds them by name.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { WorkerCode } from "../bindings/worker-loader.js";
import { effectiveRules, globFilter, type ModuleRule } from "./module-rules.js";
import type { WranglerConfig } from "./wrangler.js";

/** wrangler's default rules for JavaScript modules, before its other defaults (effectiveRules). */
const JS_RULES: ModuleRule[] = [
  { type: "ESModule", globs: ["**/*.js", "**/*.mjs"] },
  { type: "CommonJS", globs: ["**/*.cjs"] },
];

/** Every file under `dir`, outside `node_modules` and dot-directories, as workerd serve lists them. */
function filesUnder(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((e) => !e.name.startsWith(".") && e.name !== "node_modules")
    // As the entry itself is (a link to a folder is a file here, as `file_type` sees it).
    .map((e) => ({ path: join(dir, e.name), folder: e.isDirectory() }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return entries.flatMap((e) => (e.folder ? filesUnder(e.path) : [e.path]));
}

/** The modules `workerd serve` makes of the `no_bundle` project in `dir`, as a Worker's code. */
export function unbundledWorkerCode(dir: string, config: WranglerConfig): WorkerCode {
  const main = config.main as string;
  if (!/\.m?js$/.test(main))
    throw new Error(`main: ${main}: must be a .js or .mjs ES module under "no_bundle"`);
  const mainPath = resolve(dir, main);
  const base = dirname(mainPath);
  const rules = effectiveRules([...(config.rules ?? []), ...JS_RULES]).rules.map((r) => ({
    type: r.type,
    globs: r.globs.map(globFilter),
  }));
  const typeOf = (name: string) => rules.find((r) => r.globs.some((g) => g.test(name)))?.type;
  const nameOf = (path: string) => relative(base, path).split(sep).join("/");
  const modules: WorkerCode["modules"] = {};
  for (const path of [mainPath, ...filesUnder(base).filter((p) => p !== mainPath)]) {
    const name = nameOf(path);
    const type = path === mainPath ? "ESModule" : typeOf(name);
    if (!type) continue;
    const bytes = new Uint8Array(readFileSync(path));
    const text = () => new TextDecoder().decode(bytes);
    if (type === "ESModule") modules[name] = text();
    else if (type === "CommonJS") modules[name] = { cjs: text() };
    // A BOM stays part of the text, as wrangler uploads the file's bytes.
    else if (type === "Text")
      modules[name] = { text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes) };
    else if (type === "Data") modules[name] = { data: bytes };
    else if (type === "CompiledWasm") modules[name] = { wasm: bytes };
  }
  return {
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    mainModule: nameOf(mainPath),
    modules,
  };
}
