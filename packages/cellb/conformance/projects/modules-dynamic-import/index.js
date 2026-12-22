import { join } from "node:path";
import { DurableObject } from "cloudflare:workers";
import { other } from "./lib/other.js";

// What a computed `import()` gets: workerd serve bundles the project into one module, `index.js`,
// so only it and the built-in modules answer; anything else rejects with the registry's error
// (statewalker/cellb.dev#557).
const SPECIFIERS = [
  "./missing.js",
  "./lib/other.js",
  "./index.js",
  "/abs.js",
  "../up.js",
  "lodash",
  "lodash/fp",
  "nope",
  "node:nope",
  "cloudflare:nope",
  "workerd:nope",
  "https://example.com/x.js",
  "file:///bundle/index.js",
  "file:///bundle/missing.js",
  "",
  "./a.js?x#y",
  "./a b.js",
  "./lib/../a.js",
  "./lib/../../a.js",
  "data:text/javascript,export default 1",
  "http://[",
];

const attempt = async (spec) => {
  try {
    const ns = await import(spec);
    return { keys: Object.keys(ns) };
  } catch (e) {
    return { error: `${e?.name}: ${e?.message}` };
  }
};

// A specifier known only when the code runs.
const computed = (spec) => [spec][0];

const builtin = async (spec, name) => {
  try {
    const ns = await import(spec);
    return { [name]: typeof ns[name] };
  } catch (e) {
    return { error: `${e?.name}: ${e?.message}` };
  }
};

export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/import") {
      const out = {};
      for (const spec of SPECIFIERS) out[spec] = await attempt(spec);
      out.symbol = await attempt(Symbol("x"));
      out.object = await attempt({ toString: () => "./index.js" });
      // Synchronously, `import()` never throws: it rejects.
      let sync = "rejected";
      try {
        import(Symbol("y")).catch(() => {});
      } catch {
        sync = "threw";
      }
      out.sync = sync;
      out.other = other;
      return Response.json(out);
    }
    if (pathname === "/builtins")
      return Response.json({
        "node:path": await builtin("node:path", "join"),
        path: await builtin("path", "join"),
        "cloudflare:workers": await builtin("cloudflare:workers", "DurableObject"),
        // The instance a static import of it has.
        same: {
          "node:path": (await import(computed("node:path"))).join === join,
          "cloudflare:workers":
            (await import(computed("cloudflare:workers"))).DurableObject === DurableObject,
        },
      });
    return new Response("not found", { status: 404 });
  },
};
