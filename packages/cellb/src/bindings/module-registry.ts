/**
 * `import()` in a loaded Worker resolves against its own modules, as on workerd: the specifier
 * names a module of the `WorkerCode` exactly (Kitesurf names page modules by their URL), or is
 * a path relative to the importing module. The loaders bundle (esbuild on Node) or link (Blob URLs
 * in a browser) the modules, which handles a literal relative `import("./x.js")`; a computed
 * specifier, or one that is a module's whole name, is resolved at run time instead.
 *
 * `routeDynamicImports` rewrites those `import(spec)` calls of a module to
 * `__cellbImportFrom(spec, "<module name>")`; each loader defines `__cellbImportFrom` with
 * `resolveModuleName` over its own modules, falling back to the realm's `import()`.
 */
import { parse } from "acorn";

/** The name of the loaded module `spec` names from module `importer`, or `undefined`. */
export function resolveModuleName(
  spec: string,
  importer: string,
  names: ReadonlySet<string>,
): string | undefined {
  if (names.has(spec)) return spec;
  if (!/^\.{0,2}\//.test(spec)) return undefined;
  const name = new URL(spec, `file:///${importer}`).pathname.slice(1);
  return names.has(name) ? name : undefined;
}

/** The same function as source text, for a registry module generated into a bundle. */
export const RESOLVE_MODULE_NAME_SOURCE = `(spec, importer, names) => {
  if (names.has(spec)) return spec;
  if (!/^\\.{0,2}\\//.test(spec)) return undefined;
  const name = new URL(spec, "file:///" + importer).pathname.slice(1);
  return names.has(name) ? name : undefined;
}`;

/** The identifier rewritten calls use. */
export const IMPORT_FROM = "__cellbImportFrom";

/** What an ES module exports by name, and the specifiers it re-exports everything from. */
export interface ModuleExports {
  names: string[];
  stars: string[];
}

/**
 * One parse of ES module `source` (named `name`): its text with each `import(spec)` the bundler
 * cannot link routed through `__cellbImportFrom` (`routed`, undefined when there is none), and
 * its exports. `undefined` when it does not parse (the loader then reports its syntax error).
 */
export function analyzeModule(
  source: string,
  name: string,
  options: { importMeta?: string } = {},
): { routed: string | undefined; routesImports: boolean; exports: ModuleExports } | undefined {
  let ast: any;
  try {
    ast = parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
  } catch {
    return undefined;
  }
  const out = routed(ast, source, name, options.importMeta);
  return { routed: out?.text, routesImports: !!out?.imports, exports: exportsOf(ast) };
}

/** Text that may call `import()` with something other than a string literal. */
const MAY_COMPUTE_IMPORT = /\bimport\s*\(\s*[^\s"']/;

/**
 * `source` (a bundle's output) with its `import(x)` calls whose specifier is no string literal (nor
 * a template without substitutions) calling `callee(x)` instead: the ones a bundler leaves to run
 * time. `undefined` when it has none.
 */
export function routeComputedImports(source: string, callee: string): string | undefined {
  if (!MAY_COMPUTE_IMPORT.test(source)) return undefined;
  let ast: any;
  try {
    ast = parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
  } catch {
    return undefined;
  }
  const starts: number[] = [];
  const visit = (n: any) => {
    if (!n || typeof n.type !== "string") return;
    if (
      n.type === "ImportExpression" &&
      !(n.source.type === "Literal" && typeof n.source.value === "string") &&
      !(n.source.type === "TemplateLiteral" && n.source.expressions.length === 0)
    )
      starts.push(n.start);
    for (const key of Object.keys(n)) {
      const v = n[key];
      if (Array.isArray(v)) for (const c of v) visit(c);
      else if (v && typeof v === "object" && typeof v.type === "string") visit(v);
    }
  };
  visit(ast);
  if (!starts.length) return undefined;
  let out = source;
  for (const at of starts.sort((a, b) => b - a))
    out = out.slice(0, at) + callee + out.slice(at + "import".length);
  return out;
}

/** Text that may read `import.meta`. */
export const USES_IMPORT_META = /\bimport\s*\.\s*meta\b/;

/**
 * Whether ES module `source` declares `name` in its module scope (an import, a top-level `let`,
 * `const`, `class` or `function`, or a `var` outside any function), where a binding a host adds
 * at its top would clash with it; `true` when the module does not parse.
 */
export function declaresInModuleScope(source: string, name: string): boolean {
  let ast: any;
  try {
    ast = parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
  } catch {
    return true;
  }
  const bound = (p: any): boolean => {
    if (!p) return false;
    switch (p.type) {
      case "Identifier":
        return p.name === name;
      case "ObjectPattern":
        return p.properties.some((q: any) => bound(q.type === "RestElement" ? q : q.value));
      case "ArrayPattern":
        return p.elements.some(bound);
      case "AssignmentPattern":
        return bound(p.left);
      case "RestElement":
        return bound(p.argument);
      default:
        return false;
    }
  };
  const declares = (d: any): boolean =>
    !!d &&
    (d.type === "VariableDeclaration"
      ? d.declarations.some((v: any) => bound(v.id))
      : (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") && d.id?.name === name);
  for (const n of ast.body) {
    if (n.type === "ImportDeclaration" && n.specifiers.some((x: any) => x.local.name === name))
      return true;
    if (declares(n.type.startsWith("Export") ? n.declaration : n)) return true;
  }
  // A `var` in a block, a loop or a `catch` still binds in the module scope.
  let found = false;
  const visit = (n: any) => {
    if (found || !n || typeof n.type !== "string") return;
    if (/Function/.test(n.type)) return;
    if (n.type === "VariableDeclaration" && n.kind === "var" && declares(n)) found = true;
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
 * Text that may hold an `import(spec)` call: the word `import`, then `(` or a comment, after
 * optional blanks. A module without it has none, and is not parsed: a parse costs a fresh realm
 * (an isolate) tens of ms, most of it acorn's first use (#483).
 */
const MAY_CALL_IMPORT = /\bimport\s*(?:\(|\/[/*])/;

/**
 * `source` (an ES module named `name`) with each `import(spec)` that the bundler cannot link (a
 * computed specifier, or a literal that is not a relative path) calling `__cellbImportFrom(spec,
 * name)`. Returns `undefined` when there is none (or the module does not parse: the loader then
 * reports its syntax error).
 */
export function routeDynamicImports(source: string, name: string): string | undefined {
  if (!MAY_CALL_IMPORT.test(source)) return undefined;
  return analyzeModule(source, name)?.routed;
}

/** The exports of ES module `source` (`undefined` if it does not parse). */
export function moduleExports(source: string): ModuleExports | undefined {
  return analyzeModule(source, "")?.exports;
}

/**
 * `source` with its `import(spec)` calls the bundler cannot link routed (routeDynamicImports) and,
 * with `importMeta`, each `import.meta` replaced by that expression. `undefined` when nothing
 * changed; `imports` counts the routed calls.
 */
function routed(
  ast: any,
  source: string,
  name: string,
  importMeta?: string,
): { text: string; imports: number } | undefined {
  const edits: { start: number; end: number; text: string }[] = [];
  let imports = 0;
  const visit = (n: any) => {
    if (!n || typeof n.type !== "string") return;
    if (n.type === "ImportExpression") {
      const literal =
        n.source.type === "Literal" && typeof n.source.value === "string"
          ? (n.source.value as string)
          : undefined;
      if (literal === undefined || !/^\.{1,2}\//.test(literal)) {
        imports++;
        // `import(spec` → `__cellbImportFrom(spec, name`.
        edits.push({ start: n.start, end: n.start + "import".length, text: IMPORT_FROM });
        edits.push({ start: n.source.end, end: n.source.end, text: `, ${JSON.stringify(name)}` });
      }
    }
    if (
      importMeta !== undefined &&
      n.type === "MetaProperty" &&
      n.meta?.name === "import" &&
      n.property?.name === "meta"
    )
      edits.push({ start: n.start, end: n.end, text: importMeta });
    for (const key of Object.keys(n)) {
      const v = n[key];
      if (Array.isArray(v)) for (const c of v) visit(c);
      else if (v && typeof v === "object" && typeof v.type === "string") visit(v);
    }
  };
  if (source.includes("import")) visit(ast);
  if (!edits.length) return undefined;
  let out = source;
  // From the end, so earlier positions stay valid (edits never overlap).
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start || b.end - a.end))
    out = out.slice(0, start) + text + out.slice(end);
  return { text: out, imports };
}

function exportsOf(ast: any): ModuleExports {
  const names = new Set<string>();
  const stars: string[] = [];
  const nameOf = (n: any) => (n.type === "Identifier" ? n.name : String(n.value));
  const bound = (p: any) => {
    if (!p) return;
    if (p.type === "Identifier") names.add(p.name);
    else if (p.type === "ObjectPattern")
      for (const q of p.properties) bound(q.type === "RestElement" ? q.argument : q.value);
    else if (p.type === "ArrayPattern") for (const q of p.elements) bound(q);
    else if (p.type === "RestElement") bound(p.argument);
    else if (p.type === "AssignmentPattern") bound(p.left);
  };
  for (const node of ast.body) {
    if (node.type === "ExportDefaultDeclaration") names.add("default");
    else if (node.type === "ExportAllDeclaration") {
      if (node.exported) names.add(nameOf(node.exported));
      else stars.push(String(node.source.value));
    } else if (node.type === "ExportNamedDeclaration") {
      const d = node.declaration;
      if (d?.type === "VariableDeclaration") for (const v of d.declarations) bound(v.id);
      else if (d?.id) names.add(d.id.name);
      for (const s of node.specifiers ?? []) names.add(nameOf(s.exported));
    }
  }
  return { names: [...names], stars };
}

/**
 * The names of `names` that ES module `source` reads as globals: those it mentions and does not
 * declare at its top level, where a binding put in front of its text would clash with its own (a
 * SyntaxError). It is parsed only when it mentions one; one that does not parse reads none (the
 * loader then reports its syntax error).
 */
export function globalReadsOf(source: string, names: readonly string[]): string[] {
  const mentioned = names.filter((n) => new RegExp(`\\b${n}\\b`).test(source));
  if (!mentioned.length) return [];
  let ast: any;
  try {
    ast = parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
  } catch {
    return [];
  }
  const declared = topLevelNames(ast);
  return mentioned.filter((n) => !declared.has(n));
}

/** The names a module declares at its top level: its imports, variables, functions and classes. */
function topLevelNames(ast: any): Set<string> {
  const names = new Set<string>();
  const bound = (p: any) => {
    if (!p) return;
    if (p.type === "Identifier") names.add(p.name);
    else if (p.type === "ObjectPattern")
      for (const q of p.properties) bound(q.type === "RestElement" ? q.argument : q.value);
    else if (p.type === "ArrayPattern") for (const q of p.elements) bound(q);
    else if (p.type === "RestElement") bound(p.argument);
    else if (p.type === "AssignmentPattern") bound(p.left);
  };
  const declaration = (d: any) => {
    if (d?.type === "VariableDeclaration") for (const v of d.declarations) bound(v.id);
    else if (d?.id?.type === "Identifier") names.add(d.id.name);
  };
  for (const node of ast.body) {
    if (node.type === "ImportDeclaration") for (const s of node.specifiers) names.add(s.local.name);
    else if (node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration")
      declaration(node.declaration);
    else declaration(node);
  }
  return names;
}

/** `prelude` put in front of `source` on its first line (after a hashbang), so lines keep their numbers. */
export function prefixModule(source: string, prelude: string): string {
  if (!source.startsWith("#!")) return prelude + source;
  const nl = source.indexOf("\n");
  return nl < 0
    ? `${source}\n${prelude}`
    : `${source.slice(0, nl + 1)}${prelude}${source.slice(nl + 1)}`;
}

/**
 * Each module's export names, `export *` followed within the modules (as far as they resolve).
 * A module that does not parse, or a star from outside them, adds nothing. `modules` are the
 * modules' texts, or their exports already found (`analyzeModule`).
 */
export function exportNamesByModule(
  modules: Record<string, string> | Map<string, ModuleExports>,
): Record<string, string[]> {
  const own =
    modules instanceof Map
      ? modules
      : new Map(
          Object.entries(modules).map(([n, text]) => [
            n,
            moduleExports(text) ?? { names: [], stars: [] },
          ]),
        );
  const names = new Set(own.keys());
  const all = (name: string, seen: Set<string>): Set<string> => {
    const out = new Set(own.get(name)?.names ?? []);
    if (seen.has(name)) return out;
    seen.add(name);
    for (const spec of own.get(name)?.stars ?? []) {
      const target = resolveModuleName(spec, name, names);
      if (target === undefined) continue;
      for (const n of all(target, seen)) if (n !== "default") out.add(n);
    }
    return out;
  };
  return Object.fromEntries([...names].map((n) => [n, [...all(n, new Set())]]));
}

/**
 * An ES module that stands for loaded module `name` where code imports it by a specifier no
 * bundler saw (an `import()` in code built with `Function`): it takes the bundled module's
 * namespace from the realm's registry (`globalThis.__cellbLoadedModules`) and re-exports it.
 */
export function loadedModuleShim(name: string, exportNames: string[]): string {
  const ident = /^[A-Za-z_$][\w$]*$/;
  const named = exportNames.filter((n) => n !== "default" && ident.test(n));
  return [
    `const ns = await globalThis.__cellbLoadedModules.load(${JSON.stringify(name)});`,
    ...(exportNames.includes("default") ? ["export default ns.default;"] : []),
    ...(named.length ? [`export const { ${named.join(", ")} } = ns;`] : []),
  ].join("\n");
}
