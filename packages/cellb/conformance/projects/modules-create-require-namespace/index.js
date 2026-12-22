import { createRequire } from "node:module";
import path, { join } from "node:path";
import processDefault from "node:process";
import { DurableObject } from "cloudflare:workers";

export class Marker {}

// What workerd's `require()`, as `node:module`'s `createRequire()` makes it, gives
// (statewalker/cellb.dev#558). workerd serve bundles the project into one module, `index.js`:
// only it and the built-in modules answer.
const handler = {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/create") return Response.json(created());
    if (pathname === "/require") return Response.json(required());
    if (pathname === "/bases") return Response.json(bases());
    if (pathname === "/top-level") return Response.json(topLevel);
    return new Response("not found", { status: 404 });
  },
};
export default handler;

// Without the new module registry `import.meta.url` is undefined.
const BASE = import.meta.url ?? "file:///index.js";

// The default exports a static import gets, and members of the modules' namespaces.
const KNOWN = [
  ["node:path default", path],
  ["node:process default", processDefault],
  ["createRequire", createRequire],
];
const MEMBERS = { join, DurableObject, createRequire, nextTick: processDefault.nextTick };

const error = (e) => `${e?.name}: ${e?.message}`;

// A value by what it is: one of the defaults above, else its shape and what `probe` is on it
// (`same` for the member a static import gets).
const shape = (v, probe) => {
  for (const [name, known] of KNOWN) if (v === known) return name;
  if (v === handler) return "index.js default";
  if (v === null || (typeof v !== "object" && typeof v !== "function")) return { type: typeof v };
  const proto = Object.getPrototypeOf(v);
  const out = {
    tag: Object.prototype.toString.call(v),
    proto: proto === null ? null : proto === Object.prototype ? "Object.prototype" : "other",
    extensible: Object.isExtensible(v),
  };
  if (!probe) out.keys = Object.keys(v).sort();
  else out[probe] = Object.hasOwn(MEMBERS, probe) && v[probe] === MEMBERS[probe] ? "same" : typeof v[probe];
  return out;
};

const attempt = (f, probe) => {
  try {
    return shape(f(), probe);
  } catch (e) {
    return { error: error(e) };
  }
};

// Taken at the top level, while the module is evaluated.
const topLevel = {};
for (const spec of ["./index.js", "node:path", "./missing.js"])
  topLevel[spec] = attempt(() => createRequire(BASE)(spec), spec === "node:path" ? "join" : undefined);

const SPECIFIERS = [
  ["node:path", "join"],
  ["path", "join"],
  ["node:process", "nextTick"],
  ["process", "nextTick"],
  ["cloudflare:workers", "DurableObject"],
  ["cloudflare:sockets", "connect"],
  ["cloudflare:workflows", "NonRetryableError"],
  ["node:fs", "readFileSync"],
  ["fs", "readFileSync"],
  ["node:module", "createRequire"],
  ["sys", "inspect"],
  ["node:sys", "inspect"],
  ["node:nope"],
  ["nope"],
  ["lodash"],
  ["cloudflare:nope"],
  ["workerd:nope"],
  ["./index.js"],
  ["./missing.js"],
  ["../index.js"],
  ["/index.js"],
  ["/bundle/index.js"],
  ["file:///bundle/index.js"],
  ["file:///index.js"],
  ["./index.js?x"],
  ["./index.js#y"],
  [""],
  ["."],
  ["./"],
  ["http://["],
  ["https://example.com/x.js"],
  ["data:text/javascript,export default 1"],
  ["./lib/../index.js"],
  ["./a\0b.js"],
];

function required() {
  const require = createRequire(BASE);
  const out = {};
  for (const [spec, probe] of SPECIFIERS) out[spec] = attempt(() => require(spec), probe);
  out["(symbol)"] = attempt(() => require(Symbol("s")));
  out["(number)"] = attempt(() => require(1));
  out["(none)"] = attempt(() => require());
  out["(null)"] = attempt(() => require(null));
  out["(object)"] = attempt(() => require({ toString: () => "node:path" }), "join");
  out["(array)"] = attempt(() => require(["node:path"]), "join");
  out["(two)"] = attempt(() => require("node:path", "ignored"), "join");
  return out;
}

function created() {
  const require = createRequire(BASE);
  return {
    name: require.name,
    length: require.length,
    own: Object.getOwnPropertyNames(require).sort(),
    proto: Object.getPrototypeOf(require) === Function.prototype,
    resolve: typeof require.resolve,
    cache: typeof require.cache,
    fresh: createRequire(BASE) !== require,
    "node:module": shape(require("node:module"), "createRequire"),
    sameCreateRequire: require("node:module").createRequire === createRequire,
  };
}

const BASES = [
  "file:///index.js",
  "/index.js",
  "file:///bundle/index.js",
  "/bundle/index.js",
  "file:///",
  "/",
  "file:///bundle/index.js?q=1",
  "file:///bundle/index.js#h",
  "/index.js?q=1",
  "file:///bundle/lib/x.js",
  "file:///a%20b/c.js",
  "file:////x.js",
  "file://host/x.js",
  "relative.js",
  "https://example.com/",
  "",
];

function bases() {
  const out = {};
  for (const base of BASES) {
    let require;
    try {
      require = createRequire(base);
    } catch (e) {
      out[base] = { create: error(e) };
      continue;
    }
    const got = {};
    for (const spec of ["./index.js", "../index.js", "/index.js", "node:path", "./missing.js"])
      got[spec] = attempt(() => require(spec), spec === "node:path" ? "join" : undefined);
    out[base] = got;
  }
  out["(undefined)"] = attempt(() => createRequire(undefined));
  out["(url)"] = attempt(() => createRequire(new URL(BASE))("node:path"), "join");
  return out;
}
