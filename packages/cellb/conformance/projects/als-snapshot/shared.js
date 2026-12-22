// The functions AsyncLocalStorage.snapshot(), AsyncLocalStorage.bind() and AsyncResource bind,
// made in one request (a stateless one, a Durable Object's) or at the top level, then called in
// the same request, in another one, in another object (statewalker/cellb.dev#274). With
// bind_asynclocalstorage_snapshot_to_request (from 2025-06-16) those made in a request throw in
// another one; an AsyncResource is bound only when made in an async frame (inside a store, or in
// a Durable Object's event).
import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { DurableObject } from "cloudflare:workers";

const als = new AsyncLocalStorage();
const fn = () => `store=${String(als.getStore())}`;

function make() {
  const m = {};
  m.snapshot = AsyncLocalStorage.snapshot();
  m.bind = AsyncLocalStorage.bind(fn);
  const r = new AsyncResource("probe");
  m.resourceBind = r.bind(fn);
  m.resourceRun = (f) => r.runInAsyncScope(f);
  m.resourceLater = r;
  m.staticBind = AsyncResource.bind(fn);
  als.run("in", () => {
    m.snapshotIn = AsyncLocalStorage.snapshot();
    m.bindIn = AsyncLocalStorage.bind(fn);
    const inner = new AsyncResource("probe");
    m.resourceBindIn = inner.bind(fn);
    m.resourceRunIn = (f) => inner.runInAsyncScope(f);
    m.resourceLaterIn = inner;
    m.staticBindIn = AsyncResource.bind(fn);
  });
  return m;
}

/** What an AsyncLocalStorage's methods do, workerd's not those of Node (statewalker/cellb.dev#596). */
async function methods() {
  const a = new AsyncLocalStorage();
  const t = (f) => {
    try {
      return `ok ${String(f())}`;
    } catch (e) {
      return `${e?.constructor?.name}: ${e?.message}`;
    }
  };
  return {
    enterWith: t(() => a.enterWith(1)),
    enterWithIn: a.run(2, () => [t(() => a.enterWith(3)), String(a.getStore())]),
    afterEnterWith: String(a.getStore()),
    disable: t(() => a.disable()),
    disableIn: a.run(4, () => [t(() => a.disable()), String(a.getStore())]),
    exit: a.run(5, () => t(() => a.exit((x) => `${String(a.getStore())} ${x}`, "arg"))),
    exitAwaits: await a.run(6, () =>
      a.exit(async () => {
        await null;
        return String(a.getStore());
      }),
    ),
    afterExit: a.run(7, () => {
      a.exit(() => {});
      return String(a.getStore());
    }),
  };
}

/** Each function called: its result, or the error it threw. */
function call(m) {
  const out = {};
  const t = (name, f, nameOnly) => {
    try {
      out[name] = `ok ${f()}`;
    } catch (e) {
      // A TypeError's message is the engine's (V8's own words differ): its class alone.
      out[name] =
        nameOnly && e instanceof TypeError
          ? e.constructor.name
          : `${e?.constructor?.name}: ${e?.message}`;
    }
  };
  t("snapshot", () => m.snapshot(fn));
  t("snapshotIn", () => m.snapshotIn(fn));
  // Where it is checked first: the request, then the argument.
  t("snapshotNotAFunction", () => m.snapshot(42), true);
  t("bind", () => m.bind());
  t("bindIn", () => m.bindIn());
  t("resourceBind", () => m.resourceBind());
  t("resourceBindIn", () => m.resourceBindIn());
  t("resourceRun", () => m.resourceRun(fn));
  t("resourceRunIn", () => m.resourceRunIn(fn));
  // bind() called here, on a resource made there.
  t("resourceLater", () => m.resourceLater.bind(fn)());
  t("resourceLaterIn", () => m.resourceLaterIn.bind(fn)());
  t("staticBind", () => m.staticBind());
  t("staticBindIn", () => m.staticBindIn());
  if (m.constructed) t("constructed", () => m.constructed(fn));
  return out;
}

/**
 * AsyncResources a stateless request makes in workerd's async frames (statewalker/cellb.dev#597):
 * inside any `run()`, `run(undefined)` and `exit()` too, and after an `await` in one, a frame is
 * current, so the resource is bound to the request; outside every run, and after one returned,
 * none is.
 */
async function resources() {
  const other = new AsyncLocalStorage();
  return {
    outside: new AsyncResource("probe"),
    runUndefined: als.run(undefined, () => new AsyncResource("probe")),
    exit: als.exit(() => new AsyncResource("probe")),
    nestedUndefined: als.run("v", () => als.run(undefined, () => new AsyncResource("probe"))),
    otherUndefined: other.run(undefined, () => new AsyncResource("probe")),
    afterAwait: await als.run(undefined, async () => {
      await null;
      return new AsyncResource("probe");
    }),
    afterRun: (als.run(undefined, () => {}), new AsyncResource("probe")),
  };
}

/** Each resource's runInAsyncScope(): its result, or the error it threw. */
function runEach(rs) {
  const out = {};
  for (const [name, r] of Object.entries(rs)) {
    try {
      out[name] = `ok ${r.runInAsyncScope(() => "ran")}`;
    } catch (e) {
      out[name] = `${e?.constructor?.name}: ${e?.message}`;
    }
  }
  return out;
}

const top = make();
let made;
let late;
let madeResources;
const objects = {};

export class Probe extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Made as the instance is built: its I/O context is the instance's.
    this.constructed = AsyncLocalStorage.snapshot();
  }

  async fetch(request) {
    const url = new URL(request.url);
    const id = url.searchParams.get("id");
    if (url.pathname === "/do/make") {
      objects[id] = { ...make(), constructed: this.constructed };
      return Response.json(call(objects[id]));
    }
    const from = url.searchParams.get("from");
    return Response.json(call(from === "stateless" ? made : objects[from]));
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/make") {
      made = make();
      const now = call(made);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const afterTimer = call(made);
      // After the response: still this request's (its waitUntil keeps it).
      ctx.waitUntil(
        new Promise((resolve) => setTimeout(resolve, 30)).then(() => {
          late = call(made);
        }),
      );
      return Response.json({ now, afterTimer });
    }
    if (url.pathname === "/late") {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return Response.json(late ?? null);
    }
    if (url.pathname === "/use") return Response.json(call(made));
    if (url.pathname === "/methods") return Response.json(await methods());
    if (url.pathname === "/resources/make") {
      madeResources = await resources();
      return Response.json(runEach(madeResources));
    }
    if (url.pathname === "/resources/use") return Response.json(runEach(madeResources));
    // nodejs_compat's process.getBuiltinModule() gives the module imported (#596, #597).
    if (url.pathname === "/builtin") {
      if (typeof process === "undefined") return Response.json(null);
      const b = process.getBuiltinModule("node:async_hooks");
      return Response.json({
        same: b.AsyncLocalStorage === AsyncLocalStorage && b.AsyncResource === AsyncResource,
        bare: process.getBuiltinModule("async_hooks") === b,
      });
    }
    if (url.pathname === "/top") return Response.json(call(top));
    if (url.pathname === "/use-object")
      return Response.json(call(objects[url.searchParams.get("id")]));
    if (url.pathname.startsWith("/do/")) {
      const stub = env.PROBE.get(env.PROBE.idFromName(url.searchParams.get("id") ?? "a"));
      return stub.fetch(request);
    }
    return new Response("not found", { status: 404 });
  },
};
