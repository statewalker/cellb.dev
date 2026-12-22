/**
 * `node:module` for browsers (nodejs_compat): `createRequire` as workerd has it. Bundlers emit
 * `createRequire(import.meta.url)` at module scope for CommonJS dependencies that `require()`
 * built-ins: the call takes what workerd's takes, so it throws where `import.meta.url` is
 * undefined (before new_module_registry), as on workerd. In a project's bundle the `require()` it
 * makes is workerd's for the project's flags (the `__cellsGlobals.createRequire` its host
 * installs before the bundle is evaluated, workerd-require.ts: statewalker/cellb.dev#558; a
 * site's modules get a `Module` of it, moduleOf); elsewhere it loads the Node.js built-ins cellb
 * polyfills (`require("crypto")`, bare or `node:`-prefixed) and throws for anything else. The
 * default export is workerd's: a `Module` function carrying the module's functions.
 */
// The polyfills, as the browser host registers them (`__cellsNodeModules`, set before the
// Worker's code runs); not imported, as the registry includes this module.
const registry = (): Record<string, unknown> =>
  (globalThis as { __cellsNodeModules?: Record<string, unknown> }).__cellsNodeModules ?? {};

const builtins = () => Object.keys(registry()).filter((k) => k.startsWith("node:"));

export const builtinModules: string[] = [];

export function isBuiltin(id: string): boolean {
  return builtins().includes(id.startsWith("node:") ? id : `node:${id}`);
}

const PATH_REASON =
  "The argument must be a file URL object, a file URL string, or an absolute path string.";

/** A string as Node's `util.inspect` quotes it (single quotes unless the string holds one). */
function inspected(text: string): string {
  const quote = !text.includes("'")
    ? "'"
    : !text.includes('"')
      ? '"'
      : !text.includes("`")
        ? "`"
        : "'";
  const escaped = text.replace(/[\\\n\r\t\b\f]/g, (c) => JSON.stringify(c).slice(1, -1));
  return quote + (quote === "'" ? escaped.replaceAll("'", "\\'") : escaped) + quote;
}

/**
 * What workerd's `createRequire()` takes (its node/module.ts, then api/node/module.c++,
 * `ModuleUtil::createRequire`): the argument as a string, a `file:` URL or an absolute path.
 * Anything else, `undefined` too (`import.meta.url` before new_module_registry), is workerd's
 * `ERR_INVALID_ARG_VALUE` TypeError. Returns the string.
 */
export function createRequirePath(path: unknown): string {
  const text = `${path}`;
  if (!text.startsWith("/") && !text.startsWith("file:"))
    throw Object.assign(
      new TypeError(`The argument 'path' ${PATH_REASON}. Received ${inspected(text)}`),
      { code: "ERR_INVALID_ARG_VALUE" },
    );
  if (!URL.canParse(text, "file:///")) throw new TypeError(PATH_REASON);
  return text;
}

/**
 * The project's workerd createRequire(), which the host installs before it evaluates the bundle
 * this module is part of: taken then, so that code evaluated before (the realm's own instance of
 * this module, which loaded code shares) or another project's keeps this module's.
 */
const workerdCreateRequire = (
  globalThis as { __cellsGlobals?: { createRequire?: (path: unknown) => unknown } }
).__cellsGlobals?.createRequire;

export function createRequire(from: string | URL) {
  if (workerdCreateRequire) return workerdCreateRequire(from);
  createRequirePath(from);
  const require = (id: string): unknown => {
    const name = id.startsWith("node:") ? id : `node:${id}`;
    if (Object.hasOwn(registry(), name)) return registry()[name];
    const err = new Error(`Cannot find module '${id}' (nodejs_compat in a browser)`);
    (err as Error & { code?: string }).code = "MODULE_NOT_FOUND";
    throw err;
  };
  return Object.assign(require, {
    resolve: (id: string) => {
      if (isBuiltin(id)) return id.startsWith("node:") ? id : `node:${id}`;
      require(id);
      return id;
    },
    cache: Object.create(null),
  });
}

/**
 * workerd's `Module` (node/module.ts), node:module's default export: not implemented, it carries
 * the module's functions, `create` as its `createRequire`.
 */
export function moduleOf(create: (from: string | URL) => unknown): () => never {
  function Module(): never {
    throw Object.assign(new Error("The module.Module method is not implemented"), {
      code: "ERR_METHOD_NOT_IMPLEMENTED",
    });
  }
  for (const [name, value] of Object.entries({ createRequire: create, builtinModules, isBuiltin }))
    Object.defineProperty(Module, name, { value, writable: true, enumerable: true });
  return Module;
}

export default moduleOf(createRequire);
