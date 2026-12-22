// `import.meta` as workerd gives it (jsg/modules-new.c++, importMeta): with the new module
// registry (new_module_registry, on from 2026-11-17) an object with no prototype holding `main`,
// `url`, `filename`, `dirname` and `resolve`; `workerd serve` bundles every module into one named
// `index.js`, so each module sees that module's. With the original registry it is empty
// (statewalker/cellb.dev#274).
import { createRequire } from "node:module";
import { metaOfAnotherModule } from "./lib/other.js";

const describe = (meta) => ({
  prototype: Object.getPrototypeOf(meta) === null ? null : "object",
  extensible: Object.isExtensible(meta),
  keys: Reflect.ownKeys(meta).map(String),
  attrs: Reflect.ownKeys(meta).map((key) => {
    const d = Object.getOwnPropertyDescriptor(meta, key);
    return [String(key), d.writable, d.enumerable, d.configurable];
  }),
  values: Object.fromEntries(
    Reflect.ownKeys(meta).map((key) => {
      const v = meta[key];
      return [String(key), typeof v === "function" ? `function "${v.name}" length ${v.length}` : v];
    }),
  ),
});

// Called through a variable: how V8 prints `import.meta` in an error message (a test runner may
// rename it) is not what this looks at.
const meta = import.meta;
const resolve = (...args) => {
  try {
    return meta.resolve(...args);
  } catch (e) {
    return `${e.name}: ${e.message}`;
  }
};

// `node:module`'s createRequire() takes a `file:` URL or an absolute path (api/node/module.c++),
// so it throws for `import.meta.url` where that is undefined.
const attempt = (f) => {
  try {
    return f();
  } catch (e) {
    return `${e.name}: ${e.message}`;
  }
};

export default {
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/meta")
      return Response.json({ index: describe(import.meta), other: describe(metaOfAnotherModule()) });
    if (pathname === "/resolve")
      return Response.json({
        relative: resolve("./x.js"),
        parent: resolve("../y.js"),
        absolute: resolve("/z.js"),
        bare: resolve("lodash"),
        nodePrefixed: resolve("node:fs"),
        nodeBare: resolve("fs"),
        nodeSubpath: resolve("fs/promises"),
        sys: resolve("sys"),
        nodeSys: resolve("node:sys"),
        unknownNode: resolve("node:nope"),
        url: resolve("https://example.com/a/../b.js"),
        empty: resolve(""),
        query: resolve("./a.js?x=1#y"),
        encodedDots: resolve("./%2e%2e/w.js"),
        encoded: resolve("./%66.js"),
        number: resolve(1),
        object: resolve({ toString: () => "./o.js" }),
        symbol: resolve(Symbol("s")),
        invalid: resolve("http://[::1"),
        none: resolve(),
        extra: resolve("./e.js", "ignored"),
      });
    if (pathname === "/create-require")
      return Response.json({
        importMetaUrl: attempt(() => typeof createRequire(meta.url)("node:path").join),
        // A bare name ("path") is a Node.js built-in under nodejs_compat_v2 only, which this
        // project does not have; CellB's take them under nodejs_compat (compat-flags.ts).
        fileUrl: attempt(() => typeof createRequire("file:///bundle/index.js")("node:path").join),
        absolute: attempt(() => typeof createRequire("/bundle/index.js")("node:path").join),
        urlObject: attempt(() => typeof createRequire(new URL("file:///bundle/x.js"))("node:path")),
        relative: attempt(() => typeof createRequire("./index.js")),
        https: attempt(() => typeof createRequire("https://example.com/x.js")),
        none: attempt(() => typeof createRequire()),
      });
    return new Response("not found", { status: 404 });
  },
};
