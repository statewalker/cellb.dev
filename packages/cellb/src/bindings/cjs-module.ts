/**
 * A Worker Loader `{ cjs }` module as an ES module, run as workerd runs CommonJS: not in strict
 * mode unless it says so, `this` is `module.exports`, and importing it gives `module.exports` as
 * the default export.
 *
 * An ES module's own code is always strict, so the CommonJS code runs through `Function`; a realm
 * whose Content Security Policy forbids that (no 'unsafe-eval') runs it as a strict-mode function
 * in the module instead (`strictBody`). Code
 * there is invisible to the bundler (esbuild on Node, the Blob-URL loader in a browser), and its
 * `import()` would resolve against the wrong module. So the code is parsed first (acorn), and each
 * `import("x")` and `require("x")` with a literal specifier is listed in the ES module itself,
 * where the bundler sees it: `import()` calls go to `__cellbImport`, which runs the listed
 * `import("x")`, and `require("x")` returns the listed static import (a CommonJS module's
 * `module.exports`, an ES module's namespace). Other specifiers fall back to `import()` and the
 * realm's own `require`.
 */
import { type Node, parse } from "acorn";
import { resolveModuleName } from "./module-registry.js";

/** Marks the namespace of a module made here: `require()` of it gives its `module.exports`. */
const CJS_MARK = "__cellbCommonJs";

/** The parameters of the function a CommonJS module's code is the body of. */
const PARAMS = ["module", "exports", "require", "__filename", "__dirname", "__cellbImport"];

let compiles: boolean | undefined;

/**
 * Whether this realm may build a function from source text: a Content Security Policy whose
 * `script-src` has no 'unsafe-eval' forbids `new Function` (asked once per realm).
 */
export function realmCompilesFunctions(): boolean {
  if (compiles === undefined) {
    try {
      new Function("");
      compiles = true;
    } catch {
      compiles = false;
    }
  }
  return compiles;
}

/**
 * The code of a CommonJS module, for a realm that cannot build functions from source: the body of
 * a function in the ES module itself, so strict mode, which nearly every CommonJS module runs in
 * unchanged (`this` is still `module.exports`). A body strict mode cannot parse (`with`, an octal
 * literal, `await` as a name) gives a module that throws, saying why.
 */
function strictBody(body: string, name: string): string[] {
  const fn = `function __cellbCommonJsBody(${PARAMS.join(", ")}) {\n${body}\n}`;
  try {
    parse(fn, { ecmaVersion: "latest", sourceType: "module" });
  } catch {
    return [
      `throw new EvalError(${JSON.stringify(`${name}: a CommonJS module that strict mode cannot parse needs 'unsafe-eval' in the Content Security Policy, to run as a sloppy-mode function as on workerd`)});`,
    ];
  }
  return [
    fn,
    `__cellbCommonJsBody.call(module.exports, module, module.exports, __cellbRequire, ${JSON.stringify(name)}, "/", __cellbImport);`,
  ];
}

interface Scan {
  /** Literal specifiers of `import()` calls, and where each call's `import` keyword starts. */
  imports: { spec?: string; at: number }[];
  /** Literal specifiers of `require()` calls. */
  requires: Set<string>;
}

function scan(source: string): Scan | undefined {
  let ast: Node;
  try {
    ast = parse(source, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: true,
      allowHashBang: true,
    });
  } catch {
    return undefined; // `Function` reports the syntax error when the module is evaluated
  }
  const found: Scan = { imports: [], requires: new Set() };
  const literal = (n: any) =>
    n?.type === "Literal" && typeof n.value === "string" ? (n.value as string) : undefined;
  const visit = (n: any) => {
    if (!n || typeof n.type !== "string") return;
    if (n.type === "ImportExpression") found.imports.push({ spec: literal(n.source), at: n.start });
    if (
      n.type === "CallExpression" &&
      n.callee?.type === "Identifier" &&
      n.callee.name === "require" &&
      n.arguments.length === 1
    ) {
      const spec = literal(n.arguments[0]);
      if (spec !== undefined) found.requires.add(spec);
    }
    for (const key of Object.keys(n)) {
      const v = n[key];
      if (Array.isArray(v)) for (const c of v) visit(c);
      else if (v && typeof v === "object" && typeof v.type === "string") visit(v);
    }
  };
  visit(ast);
  return found;
}

/**
 * `names`: the loaded Worker's modules. Only a specifier that names one of them is listed (a
 * relative path the bundler links): any other `require()` falls back to the realm's own, or throws
 * when it is called, so `try { require("optional") } catch {}` works as in CommonJS; any other
 * `import()` goes through the realm's resolution (the loaders' module registry).
 */
export function commonJsModule(
  source: string,
  name: string,
  names?: ReadonlySet<string>,
  options: { compileFunctions?: boolean } = {},
): string {
  const found = scan(source) ?? { imports: [], requires: new Set<string>() };
  const listed = (spec: string | undefined): spec is string =>
    spec !== undefined &&
    /^\.{1,2}\//.test(spec) &&
    (!names || resolveModuleName(spec, name, names) !== undefined);
  // Each `import(…)` keyword becomes `__cellbImport` (same length: positions stay valid).
  let body = source;
  for (const { at } of [...found.imports].sort((a, b) => b.at - a.at))
    body = `${body.slice(0, at)}__cellbImport${body.slice(at + "import".length)}`;
  const q = JSON.stringify;
  const requires = [...found.requires].filter(listed);
  const imports = [...new Set(found.imports.map((i) => i.spec).filter(listed))];
  const lines = [
    ...requires.map((spec, i) => `import * as __cellbDep${i} from ${q(spec)};`),
    `const __cellbRequired = { ${requires.map((spec, i) => `${q(spec)}: __cellbDep${i}`).join(", ")} };`,
    `const __cellbImported = { ${imports.map((spec) => `${q(spec)}: () => import(${q(spec)})`).join(", ")} };`,
    "const __cellbImport = (spec) => (__cellbImported[spec] ?? (() => import(spec)))();",
    "const __cellbRequire = (spec) => {",
    "  const ns = __cellbRequired[spec];",
    `  if (ns) return ns.${CJS_MARK} ? ns.default : ns;`,
    '  if (typeof require === "function") return require(spec);',
    "  throw new Error(`Cannot find module '${spec}'`);",
    "};",
    "const module = { exports: {} };",
    ...((options.compileFunctions ?? realmCompilesFunctions())
      ? [
          `new Function(${PARAMS.map((p) => q(p)).join(", ")}, ${q(`${body}\n//# sourceURL=${name.replace(/\s/g, "%20")}`)})`,
          `  .call(module.exports, module, module.exports, __cellbRequire, ${q(name)}, "/", __cellbImport);`,
        ]
      : strictBody(body, name)),
    `export const ${CJS_MARK} = true;`,
    "export default module.exports;",
  ];
  return lines.join("\n");
}
