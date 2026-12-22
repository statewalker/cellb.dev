// Modules of code a Worker Loader loads, by that code's own compatibility date and flags
// (statewalker/cellb.dev#274): what a CommonJS module's `require()` gives of an ES module, a
// CommonJS one, text, JSON and data (api/commonjs.c++, jsg/modules.c++'s `requireImpl` and
// jsg/modules-new.c++'s `maybeUnwrapDefault`), and the errors of what it cannot find; and the
// loaded Worker's own `Cloudflare` global and each module's own `import.meta`.

// What a value is, as JSON can say it.
const DESCRIBE = `(v) => {
  if (v === undefined) return "undefined";
  if (typeof v !== "object" || v === null) return typeof v;
  return {
    keys: Reflect.ownKeys(v).map(String),
    tag: Object.prototype.toString.call(v),
    prototype: Object.getPrototypeOf(v) === null ? null : "object",
    kind: v.kind,
  };
}`;

const REQUIRING = `
const describe = ${DESCRIBE};
const attempt = (f) => {
  try {
    const v = f();
    return typeof v === "string" ? v : describe(v);
  } catch (e) {
    return e.name + ": " + e.message;
  }
};
// A specifier known only when the code runs.
const computed = (spec) => require(spec);
const noDefault = require("./esm-no-default.js");
module.exports = {
  esmDefault: describe(require("./esm-default.js")),
  esmUnwrap: describe(require("./esm-unwrap.js")),
  esmModuleExports: describe(require("./esm-module-exports.js")),
  esmNoDefault: describe(noDefault),
  // The same value each time, and whether it can be changed.
  esmNoDefaultAgain: require("./esm-no-default.js") === noDefault,
  esmNoDefaultWritable: attempt(() => {
    noDefault.named = 5;
    return noDefault.named === 5 ? "written" : "kept";
  }),
  nested: describe(require("./lib/nested.js")),
  text: describe(require("./t.txt")),
  json: describe(require("./j.json")),
  data: attempt(() => {
    const v = require("./b.bin");
    return v instanceof ArrayBuffer ? "ArrayBuffer" : v;
  }),
  commonJs: describe(require("./k.cjs")),
  missing: attempt(() => require("./missing.js")),
  bare: attempt(() => require("lodash")),
  outside: attempt(() => require("../outside.js")),
  absolute: attempt(() => require("/abs.js")),
  unknownNode: attempt(() => require("node:nope")),
  unknownCloudflare: attempt(() => require("cloudflare:nope")),
  computedMissing: attempt(() => computed("./also-missing.js")),
  computedOutside: attempt(() => computed("../../far.js")),
  computedListed: attempt(() => computed("./esm-default.js")),
};
`;

const MAIN = `
import report from "./requiring.cjs";
export default {
  fetch() {
    return Response.json(report);
  },
};
`;

const requireCode = (compatibilityDate, compatibilityFlags = []) => ({
  compatibilityDate,
  compatibilityFlags,
  mainModule: "main.js",
  modules: {
    "main.js": MAIN,
    "requiring.cjs": { cjs: REQUIRING },
    "esm-default.js": `export default { kind: "default" }; export const named = 1;`,
    "esm-unwrap.js": `export default { kind: "unwrapped" }; export const __cjsUnwrapDefault = true;`,
    "esm-module-exports.js": `const exported = { kind: "module.exports" }; export { exported as "module.exports" }; export default { kind: "default" };`,
    "esm-no-default.js": `export const named = 2;`,
    "lib/nested.js": `export default { kind: "nested" };`,
    "t.txt": { text: "hello" },
    "j.json": { json: { a: 1 } },
    "b.bin": { data: new Uint8Array([1, 2]) },
    "k.cjs": { cjs: `module.exports = { kind: "commonjs" }; exports.extra = 1;` },
  },
});

// The loaded Worker's own `Cloudflare` and each module's own `import.meta`.
const META_MAIN = `
import { metaOfAnotherModule } from "./lib/other.js";
const describeMeta = (meta) => ({
  prototype: Object.getPrototypeOf(meta) === null ? null : "object",
  keys: Reflect.ownKeys(meta).map(String),
  values: Object.fromEntries(
    Reflect.ownKeys(meta).map((key) => [String(key), typeof meta[key] === "function" ? "function" : meta[key]]),
  ),
  resolved: typeof meta.resolve === "function" ? meta.resolve("./x.js") : null,
});
const FLAGS = ["new_module_registry", "nodejs_compat", "export_commonjs_default", "set_tostring_tag"];
export default {
  fetch() {
    return Response.json({
      cloudflare: String(Cloudflare),
      flags: Object.fromEntries(FLAGS.map((f) => [f, Cloudflare.compatibilityFlags[f]])),
      main: describeMeta(import.meta),
      other: describeMeta(metaOfAnotherModule()),
    });
  },
};
`;

const metaCode = (compatibilityDate, compatibilityFlags = []) => ({
  compatibilityDate,
  compatibilityFlags,
  mainModule: "main.js",
  modules: {
    "main.js": META_MAIN,
    "lib/other.js": "export const metaOfAnotherModule = () => import.meta;",
  },
});

// A loaded Worker's modules are its own (not one bundle): a computed `import()` reaches them, and
// anything else rejects with the registry's error (statewalker/cellb.dev#557).
const IMPORT_MAIN = `
import { fromLib } from "./lib/other.js";
const attempt = async (spec, from = (s) => import(s)) => {
  try {
    const ns = await from(spec);
    return { keys: Object.keys(ns) };
  } catch (e) {
    return { error: e.name + ": " + e.message };
  }
};
const builtin = async (spec, name) => {
  try {
    return { [name]: typeof (await import(spec))[name] };
  } catch (e) {
    return { error: e.name + ": " + e.message };
  }
};
const SPECIFIERS = ["./lib/other.js", "lib/other.js", "/lib/other.js", "./missing.js", "../up.js", "nope",
  "node:nope", "cloudflare:nope", "https://example.com/x.js", "file:///bundle/main.js", "", "./main.js?x",
  "data:text/javascript,export default 1", "http://["];
export default {
  async fetch() {
    const out = {};
    for (const spec of SPECIFIERS) out[spec] = await attempt(spec);
    out.symbol = await attempt(Symbol("x"));
    // From a module in a folder: against its own name.
    out.fromLib = { "./x.js": await attempt("./x.js", fromLib), "./other.js": await attempt("./other.js", fromLib) };
    out["cloudflare:workers"] = await builtin("cloudflare:workers", "DurableObject");
    return Response.json(out);
  },
};
`;

// A Node.js module, imported statically and by a computed specifier: the same module.
const IMPORT_NODE_MAIN = `
import { join } from "node:path";
const computed = (spec) => [spec][0];
export default {
  async fetch() {
    const ns = await import(computed("node:path"));
    return Response.json({ static: typeof join, computed: typeof ns.join, same: ns.join === join });
  },
};
`;

const importNodeCode = (compatibilityDate, compatibilityFlags = []) => ({
  compatibilityDate,
  compatibilityFlags,
  mainModule: "main.js",
  modules: { "main.js": IMPORT_NODE_MAIN },
});

const importCode = (compatibilityDate, compatibilityFlags = []) => ({
  compatibilityDate,
  compatibilityFlags,
  mainModule: "main.js",
  modules: {
    "main.js": IMPORT_MAIN,
    "lib/other.js": "export const fromLib = (s) => import(s);",
  },
});

// What the loaded Worker's own global scope refuses (statewalker/cellb.dev#569): fetch() rejects
// with workerd's error while its module is evaluated and in the microtasks queued then, though
// its loader runs a request.
const GLOBAL_SCOPE_MAIN = `
const outcome = (run) => {
  try {
    const v = run();
    if (v && typeof v.then === "function")
      return v.then(
        (r) => ({ resolved: Object.prototype.toString.call(r) }),
        (e) => ({ rejected: e.name + ": " + e.message }),
      );
    return { returned: typeof v };
  } catch (e) {
    return { threw: e.name + ": " + e.message };
  }
};
const OPERATIONS = {
  fetch: () => fetch("http://127.0.0.1:9/"),
  mathRandom: () => Math.random(),
  newRequest: () => new Request("http://x/"),
};
const tryAll = () => Object.fromEntries(Object.entries(OPERATIONS).map(([n, op]) => [n, outcome(op)]));
const settled = async (outcomes) => {
  const out = {};
  for (const [n, v] of Object.entries(outcomes)) out[n] = await v;
  return out;
};
const atGlobalScope = tryAll();
const inMicrotask = Promise.resolve().then(tryAll);
let chain = Promise.resolve();
for (let i = 0; i < 20; i++) chain = chain.then(() => undefined);
const inLaterMicrotask = chain.then(tryAll);
export default {
  async fetch() {
    return Response.json({
      global: await settled(atGlobalScope),
      microtask: await settled(await inMicrotask),
      laterMicrotask: await settled(await inLaterMicrotask),
    });
  },
};
`;

const globalScopeCode = (compatibilityDate, compatibilityFlags = []) => ({
  compatibilityDate,
  compatibilityFlags,
  mainModule: "main.js",
  modules: { "main.js": GLOBAL_SCOPE_MAIN },
});

const CASES = {
  // new_module_registry, nodejs_compat and require_returns_default_export by date.
  new: ["2026-12-17"],
  // The legacy registry: export_commonjs_default and require_returns_default_export.
  legacy: ["2026-11-16"],
  // require_returns_default_export without export_commonjs_default: a copy of a namespace.
  "legacy-copy": ["2026-11-16", ["export_commonjs_namespace"]],
  // Neither: namespaces.
  old: ["2022-01-01"],
  // export_commonjs_default alone.
  early: ["2025-01-01"],
  // The new registry reads neither flag.
  "new-namespace": ["2026-12-17", ["export_commonjs_namespace", "require_returns_namespace"]],
};

export default {
  async fetch(request, env) {
    const [, what, name] = new URL(request.url).pathname.split("/");
    const c = CASES[name];
    const code = {
      require: requireCode,
      meta: metaCode,
      import: importCode,
      "import-node": importNodeCode,
      "global-scope": globalScopeCode,
    }[what];
    if (!code || !c) return new Response("not found", { status: 404 });
    try {
      const worker = env.LOADER.get(`${what}-${name}`, () => code(...c));
      return await worker.getEntrypoint().fetch(request);
    } catch (e) {
      return new Response(`${e.name}: ${e.message}`, { status: 500 });
    }
  },
};
