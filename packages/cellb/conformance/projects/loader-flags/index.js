// Code a Worker Loader loads, with its own date and flags: each route loads one and answers what
// it answers.

/** Code under `nodejs_als` alone, at a date before nodejs_compat_v2: node:async_hooks, no more. */
const ALS = `
import { AsyncLocalStorage } from "node:async_hooks";
const als = new AsyncLocalStorage();
const t = (f) => {
  try {
    return "ok " + String(f());
  } catch (e) {
    return e?.constructor?.name + ": " + e?.message;
  }
};
export default {
  fetch() {
    return Response.json({
      store: als.run(42, () => als.getStore()),
      process: typeof process,
      buffer: typeof Buffer,
      // workerd's AsyncLocalStorage (statewalker/cellb.dev#596).
      enterWith: als.run(1, () => [t(() => als.enterWith(2)), als.getStore()]),
      disable: als.run(3, () => [t(() => als.disable()), als.getStore()]),
      exit: als.run(4, () => t(() => als.exit(() => als.getStore()))),
    });
  },
};`;

/** Code under `nodejs_compat`: every node:* module, and the bare names. */
const NODE_COMPAT = `
import { Buffer } from "node:buffer";
import { join } from "path";
import { AsyncLocalStorage } from "node:async_hooks";
export default {
  fetch() {
    return Response.json({
      hex: Buffer.from("hi").toString("hex"),
      path: join("a", "b"),
      als: typeof AsyncLocalStorage,
      process: typeof process,
    });
  },
};`;

const routes = {
  "/node-compat": (env) =>
    env.LOADER.get("node-compat", () => ({
      compatibilityDate: "2026-12-17",
      compatibilityFlags: ["nodejs_compat"],
      mainModule: "main.js",
      modules: { "main.js": NODE_COMPAT },
    })),
  "/als": (env) =>
    env.LOADER.get("als", () => ({
      compatibilityDate: "2025-01-01",
      compatibilityFlags: ["nodejs_als"],
      mainModule: "main.js",
      modules: { "main.js": ALS },
    })),
};

export default {
  async fetch(request, env) {
    const route = routes[new URL(request.url).pathname];
    if (!route) return new Response("no such route", { status: 404 });
    const answer = await route(env).getEntrypoint().fetch("http://loaded/");
    return new Response(await answer.text(), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  },
};
