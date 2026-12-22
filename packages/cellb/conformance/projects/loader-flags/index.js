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

/**
 * Code whose listener throws: under spec_compliant_dispatch_exceptions (its own, from 2026-09-15)
 * the exception is reported at its own global and the next listener runs; without it, it ends the
 * dispatch and propagates (statewalker/cellb.dev#600).
 */
const DISPATCH = `
const errors = [];
addEventListener("error", (e) => {
  errors.push(e.message);
  e.preventDefault();
});
export default {
  fetch() {
    const t = new EventTarget();
    const seen = [];
    t.addEventListener("x", () => {
      throw new Error("listener boom");
    });
    t.addEventListener("x", () => seen.push("second"));
    let thrown = "none";
    try {
      t.dispatchEvent(new Event("x"));
    } catch (e) {
      thrown = String(e?.message);
    }
    return Response.json({ thrown, seen, errors: errors.splice(0) });
  },
};`;

/**
 * A snapshot made in one call and run in the next: each call into loaded code is a request of its
 * own, so under its own bind_asynclocalstorage_snapshot_to_request (from 2025-06-16) it throws
 * (statewalker/cellb.dev#600).
 */
const BIND = `
import { AsyncLocalStorage } from "node:async_hooks";
import { WorkerEntrypoint } from "cloudflare:workers";
let made;
export default class extends WorkerEntrypoint {
  make() {
    made = AsyncLocalStorage.snapshot();
    return "made";
  }
  use() {
    try {
      return made(() => "ran");
    } catch (e) {
      return e.constructor.name + ": " + e.message;
    }
  }
}`;

/** What the loading Worker's own global `error` listener saw. */
const callerErrors = [];
addEventListener("error", (e) => {
  callerErrors.push(e.message);
  e.preventDefault();
});

const loaded = (env, id, compatibilityDate, compatibilityFlags, main) =>
  env.LOADER.get(id, () => ({
    compatibilityDate,
    compatibilityFlags,
    mainModule: "main.js",
    modules: { "main.js": main },
  }));

const routes = {
  "/dispatch-report": (env) => loaded(env, "dispatch-report", "2026-12-17", [], DISPATCH),
  "/dispatch-early": (env) => loaded(env, "dispatch-early", "2026-01-01", [], DISPATCH),
  "/dispatch-flag": (env) =>
    loaded(env, "dispatch-flag", "2026-12-17", ["no_spec_compliant_dispatch_exceptions"], DISPATCH),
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

/** Two calls into one entrypoint from one request of the loading Worker. */
async function twice(stub) {
  return [await stub.make(), await stub.use()];
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/caller-errors") return Response.json(callerErrors.splice(0));
    if (path === "/bind-on")
      return Response.json(
        await twice(loaded(env, "bind-on", "2026-12-17", [], BIND).getEntrypoint()),
      );
    if (path === "/bind-off")
      return Response.json(
        await twice(loaded(env, "bind-off", "2025-01-01", ["nodejs_als"], BIND).getEntrypoint()),
      );
    const route = routes[path];
    if (!route) return new Response("no such route", { status: 404 });
    const answer = await route(env).getEntrypoint().fetch("http://loaded/");
    return new Response(await answer.text(), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  },
};
