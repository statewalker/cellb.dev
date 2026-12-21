// What crosses a Worker boundary, as `workerd serve` gives it (statewalker/cellb.dev#274):
// `ctx.exports.default` is the default export's entrypoint, its RPC checked as workerd checks a
// plain object's.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadNodeProject, loadProject, nodeSqliteOpener, PRIVATE_NETWORK } from "../src/node.js";

const CHILD = `export default {
  fetch(req) {
    const url = new URL(req.url);
    const text = url.searchParams.get("text");
    return new Response("child", {
      status: Number(url.searchParams.get("status")),
      ...(text === null ? {} : { statusText: text }),
    });
  },
};`;

const WORKER = `
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

const CHILD = ${JSON.stringify(CHILD)};

function answer(req) {
  const url = new URL(req.url);
  const text = url.searchParams.get("text");
  return new Response("answered", {
    status: Number(url.searchParams.get("status") ?? 200),
    ...(text === null ? {} : { statusText: text }),
    headers: { "x-a": "1" },
  });
}

const IMMUTABLE = "Can't modify immutable headers.";
/** What set(), append() and delete() do to \`h\`: "ok", or the message they threw. */
function changes(h) {
  const tried = (f) => {
    try {
      f();
      return "ok";
    } catch (e) {
      return e.message === IMMUTABLE ? "immutable" : e.constructor.name + ": " + e.message;
    }
  };
  return [tried(() => h.set("x-new", "1")), tried(() => h.append("x-new", "2")), tried(() => h.delete("x-a"))];
}

export class Obj extends DurableObject {
  fetch(req) {
    if (new URL(req.url).pathname === "/request") return Response.json(changes(req.headers));
    return answer(req);
  }
}

export class Loop extends WorkerEntrypoint {
  fetch(req) {
    if (new URL(req.url).pathname === "/request") return Response.json(changes(req.headers));
    return answer(req);
  }
  echo(value) {
    return value;
  }
  headersOf(h) {
    return changes(h);
  }
}

export class Zeta extends WorkerEntrypoint {}
export const mid = {
  greet(arg, env, ctx) {
    return "mid " + arg;
  },
};
export function helper() {}

const settled = async (f) => {
  try {
    return { ok: await f() };
  } catch (e) {
    return { error: e.constructor.name + ": " + e.message };
  }
};

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const loaded = () =>
      env.LOADER.get("child", () => ({
        compatibilityDate: "2026-01-01",
        mainModule: "c.js",
        modules: { "c.js": CHILD },
      }));
    switch (url.pathname) {
      case "/reason":
        return answer(req);
      case "/across": {
        const q = url.search;
        const via = {
          loop: () => ctx.exports.Loop.fetch("http://x/reason" + q),
          default: () => ctx.exports.default.fetch("http://x/reason" + q),
          object: () => env.OBJ.getByName("a").fetch("http://x/reason" + q),
          service: () => env.SELF.fetch("http://x/reason" + q),
          loader: () => loaded().getEntrypoint().fetch("http://x/reason" + q),
        };
        const out = {};
        for (const [name, f] of Object.entries(via)) {
          const r = await f();
          out[name] = [r.status, r.statusText, r.url];
          await r.arrayBuffer();
        }
        const asset = await env.ASSETS.fetch("http://x/a.txt");
        const missing = await env.ASSETS.fetch("http://x/missing.txt");
        out.assets = [[asset.status, asset.statusText, asset.url], [missing.status, missing.statusText, missing.url]];
        return Response.json(out);
      }
      case "/outside": {
        const r = await fetch(url.searchParams.get("t"));
        return Response.json([r.status, r.statusText, r.url, changes(r.headers)]);
      }
      // Answers handed on as they came: a server's, a Durable Object's, an entrypoint's.
      case "/through":
        return fetch(url.searchParams.get("t"));
      case "/forward":
        return env.OBJ.getByName("a").fetch(req);
      case "/forward-loop":
        return ctx.exports.Loop.fetch(req);
      case "/exports": {
        const d = ctx.exports.default;
        return Response.json({
          keys: Object.keys(ctx.exports),
          fetch: await settled(async () => {
            const r = await d.fetch("http://x/reason?status=404");
            return [r.status, r.statusText, await r.text()];
          }),
          props: await settled(async () => (await d({ props: { a: 1 } }).fetch("http://x/props")).text()),
          greet: await settled(() => d.greet("a")),
          mid: await settled(() => ctx.exports.mid.greet("b")),
          greetTwo: await settled(() => d.greet("a", "b")),
          wide: await settled(() => d.wide("a")),
          value: await settled(() => d.value(1)),
          missing: await settled(() => d.missing(1)),
          reserved: await settled(() => d.alarm(1)),
        });
      }
      case "/props":
        return new Response(JSON.stringify(ctx.props));
      case "/immutable": {
        const obj = env.OBJ.getByName("i");
        const outside = await fetch(url.searchParams.get("t"));
        const crossed = await ctx.exports.Loop.fetch("http://x/reason");
        const error = Response.error();
        return Response.json({
          request: changes(req.headers),
          requestClone: changes(req.clone().headers),
          requestCopy: changes(new Request(req).headers),
          objectRequest: await (await obj.fetch("http://x/request")).json(),
          loopRequest: await (await ctx.exports.Loop.fetch("http://x/request")).json(),
          object: changes((await obj.fetch("http://x/reason")).headers),
          loop: changes(crossed.headers),
          loopClone: changes(crossed.clone().headers),
          loopCopy: changes(new Response("y", crossed).headers),
          service: changes((await env.SELF.fetch("http://x/reason")).headers),
          loader: changes((await loaded().getEntrypoint().fetch("http://x/reason?status=200")).headers),
          asset: changes((await env.ASSETS.fetch("http://x/a.txt")).headers),
          outside: changes(outside.headers),
          outsideCopy: changes(new Headers(outside.headers)),
          redirect: changes(Response.redirect("http://x/y", 302).headers),
          error: changes(error.headers),
          local: changes(new Response("x").headers),
          rpcResponse: changes((await ctx.exports.Loop.echo(new Response("e"))).headers),
          rpcHeaders: await ctx.exports.Loop.headersOf(req.headers),
          rpcLocalHeaders: await ctx.exports.Loop.headersOf(new Headers()),
        });
      }
    }
    return new Response("not found", { status: 404 });
  },
  greet(arg, env, ctx) {
    return "hi " + arg + " " + typeof env.OBJ + " " + typeof ctx.waitUntil;
  },
  wide(a, b, env, ctx) {
    return "wide";
  },
  value: 42,
};
`;

const dirs: string[] = [];
function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "cellb-worker-api-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "worker-api",
      main: "index.js",
      compatibility_date: "2026-01-01",
      durable_objects: { bindings: [{ name: "OBJ", class_name: "Obj" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Obj"] }],
      services: [{ binding: "SELF", service: "worker-api", entrypoint: "Loop" }],
      worker_loaders: [{ binding: "LOADER" }],
      assets: { directory: "./public", binding: "ASSETS", run_worker_first: true },
    }),
  );
  writeFileSync(join(dir, "index.js"), WORKER);
  mkdirSync(join(dir, "public"));
  writeFileSync(join(dir, "public/a.txt"), "asset");
  return dir;
}

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Loaded = { fetch(req: Request): Promise<Response>; close(): Promise<void> };
const loaders: [string, () => Promise<Loaded>][] = [
  [
    "loadNodeProject",
    async () => {
      const { runtime } = await loadNodeProject(project(), {
        openSql: nodeSqliteOpener(),
        files: new MemFilesApi(),
        network: PRIVATE_NETWORK,
      });
      return { fetch: (r) => runtime.fetch(r), close: () => runtime.close() };
    },
  ],
  ["loadProject", () => loadProject(project(), { network: PRIVATE_NETWORK })],
];

describe.each(loaders)("P274 what crosses a Worker boundary (%s)", (_name, load) => {
  let worker: Loaded;
  beforeAll(async () => {
    worker = await load();
  }, 60_000);
  afterAll(() => worker?.close());
  const get = (path: string) => worker.fetch(new Request(`http://worker${path}`));

  it("ctx.exports.default is the default export's entrypoint, checked as workerd checks it", async () => {
    const { fetch, ...calls } = await (await get("/exports")).json();
    expect([fetch.ok[0], fetch.ok[2]]).toEqual([404, "answered"]);
    expect(calls).toEqual({
      keys: ["default", "mid", "Loop", "Zeta", "Obj", "helper"],
      props: { ok: '{"a":1}' },
      greet: { ok: "hi a object function" },
      mid: { ok: "mid b" },
      greetTwo: {
        error:
          'TypeError: Attempted to call RPC function "greet" with the wrong number of arguments. When calling a top-level handler function that is not declared as part of a class, you must always send exactly one argument. In order to support variable numbers of arguments, the server must use class-based syntax (extending WorkerEntrypoint) instead.',
      },
      wide: {
        error:
          'TypeError: Cannot call handler function "wide" over RPC because it has the wrong number of arguments. A simple function handler can only be called over RPC if it has exactly the arguments (arg, env, ctx), where only the first argument comes from the client. To support multi-argument RPC functions, use class-based syntax (extending WorkerEntrypoint) instead.',
      },
      value: { error: 'TypeError: "value" is not a function.' },
      missing: { error: 'TypeError: The RPC receiver does not implement the method "missing".' },
      reserved: {
        error: "TypeError: 'alarm' is a reserved method and cannot be called over RPC.",
      },
    });
  });
});
