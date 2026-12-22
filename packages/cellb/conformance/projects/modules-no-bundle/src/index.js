// A project workerd serve loads as separate modules (`no_bundle`): each module has its own
// `import.meta`, `main` for the entry module alone (statewalker/cellb.dev#560).
import { createRequire } from "node:module";
import greeting from "./lib/greeting.txt";
import counter from "./lib/counter.cjs";
import { importHere, meta as otherMeta, metaOf } from "./lib/other.js";
import { meta as utilMeta } from "./lib/util.mjs";

const describe = (meta) => ({
  keys: Reflect.ownKeys(meta).map(String),
  main: meta.main,
  url: meta.url,
  filename: meta.filename,
  dirname: meta.dirname,
  resolved: typeof meta.resolve === "function" ? meta.resolve("./x.js") : meta.resolve,
});

const outcome = async (run) => {
  try {
    const m = await run();
    return { keys: Object.keys(m).sort(), default: typeof m.default === "string" ? m.default : typeof m.default };
  } catch (e) {
    return `${e.name}: ${e.message}`;
  }
};

// Called through a variable, so that a bundler cannot see it.
const load = (specifier) => import(specifier);

// workerd's require() finds the project's modules from the path given createRequire() (the
// original registry's `import.meta` has no `url`).
const require = createRequire(import.meta.url ?? "/bundle/index.js");
const attempt = (f) => {
  try {
    return f();
  } catch (e) {
    return `${e.name}: ${e.message}`;
  }
};
const keysOf = (ns) => Object.keys(ns).sort();

export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/meta")
      return Response.json({
        index: describe(import.meta),
        other: describe(otherMeta),
        util: describe(utilMeta),
        sameObject: otherMeta === metaOf(),
      });
    if (pathname === "/modules")
      return Response.json({
        greeting,
        counter: [counter.next(), counter.next(), counter.kind],
        // The same module, whatever the specifier names it by.
        sameInstance: (await import("./lib/other.js")).meta === otherMeta,
        computedSame: (await load("./lib/other.js")).meta === otherMeta,
        computedText: await outcome(() => load("./lib/greeting.txt")),
        computedUnused: await outcome(() => load("./unused.js")),
        // Resolved against lib/other.js's name, not this one's.
        fromOther: await outcome(() => importHere("./util.mjs")),
        fromOtherParent: await outcome(() => importHere("../unused.js")),
        json: await outcome(() => load("./lib/data.json")),
        missing: await outcome(() => load("./lib/missing.js")),
        byUrl: await outcome(() => load("file:///bundle/lib/util.mjs")),
      });
    if (pathname === "/require")
      return Response.json({
        path: attempt(() => typeof require("node:path").join),
        other: attempt(() => keysOf(require("./lib/other.js"))),
        otherSame: attempt(() => require("./lib/other.js").meta === otherMeta),
        byUrl: attempt(() => require("file:///bundle/lib/other.js").meta === otherMeta),
        counter: attempt(() => require("./lib/counter.cjs").next()),
        text: attempt(() => require("./lib/greeting.txt")),
        self: attempt(() => keysOf(require("./index.js"))),
        fromOther: attempt(() => keysOf(createRequire("file:///bundle/lib/other.js")("./util.mjs"))),
        missing: attempt(() => require("./lib/missing.js")),
        json: attempt(() => require("./lib/data.json")),
      });
    return new Response("not found", { status: 404 });
  },
};
